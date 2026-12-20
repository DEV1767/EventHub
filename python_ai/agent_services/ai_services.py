import hashlib
import json
import os
import sys
from typing import Any
from dotenv import load_dotenv, find_dotenv

load_dotenv(find_dotenv())

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from groq_keys import get_groq_api_keys, build_chat_groq
from langchain_core.messages import HumanMessage
from langgraph.prebuilt import create_react_agent
from langgraph.checkpoint.memory import MemorySaver

try:
    from langsmith import traceable
except ImportError:
    def traceable(*args, **kwargs):
        return lambda fn: fn

try:
    from guardrails import GuardrailEngine
except ImportError:
    from python_ai.guardrails import GuardrailEngine

try:
    from prompts import OPERATIONS_AGENT_SYSTEM_PROMPT
except ImportError:
    from python_ai.prompts import OPERATIONS_AGENT_SYSTEM_PROMPT

from agent_services.tools import create_scoped_tools
from agent_services.db_client import get_redis

AGENT_CACHE_TTL_SEC = int(os.getenv("AGENT_CACHE_TTL_SEC", "60"))
AGENT_MAX_TOKENS = int(os.getenv("AGENT_MAX_TOKENS", "700"))
_NON_CACHEABLE_MARKERS = (
    "unable to retrieve",
    "temporarily unavailable",
    "access restricted",
    "request denied",
    "unauthorized",
    "error retrieving",
    "please try again",
)


def _cache_key(event_id: str, user_role: str, user_id: str, query: str) -> str:
    role_norm = (user_role or "coordinator").strip().lower()
    uid_scope = str(user_id or "") if role_norm not in {"organiser", "faculty", "admin"} else "org"
    q_norm = " ".join((query or "").lower().split())
    digest = hashlib.sha256(f"{event_id}|{role_norm}|{uid_scope}|{q_norm}".encode("utf-8")).hexdigest()[:24]
    return f"agent:ops:cache:{event_id}:{digest}"


def _extract_usage(messages: list[Any]) -> dict[str, int]:
    prompt_t = completion_t = total_t = 0
    for msg in messages:
        meta = getattr(msg, "usage_metadata", None) or {}
        if isinstance(meta, dict) and meta:
            prompt_t += int(meta.get("input_tokens") or meta.get("prompt_tokens") or 0)
            completion_t += int(meta.get("output_tokens") or meta.get("completion_tokens") or 0)
            total_t += int(meta.get("total_tokens") or 0)
        else:
            resp_meta = getattr(msg, "response_metadata", None) or {}
            tu = resp_meta.get("token_usage") or resp_meta.get("usage") or {}
            if isinstance(tu, dict):
                prompt_t += int(tu.get("prompt_tokens") or tu.get("input_tokens") or 0)
                completion_t += int(tu.get("completion_tokens") or tu.get("output_tokens") or 0)
                total_t += int(tu.get("total_tokens") or 0)
    if total_t == 0:
        total_t = prompt_t + completion_t
    return {
        "prompt_tokens": prompt_t,
        "completion_tokens": completion_t,
        "total_tokens": total_t,
    }


def _is_cacheable_answer(answer: str) -> bool:
    low = (answer or "").strip().lower()
    if len(low) < 8:
        return False
    return not any(m in low for m in _NON_CACHEABLE_MARKERS)


class EventOperationsAgent:

    def __init__(self, model_name: str = "openai/gpt-oss-20b", max_tokens: int = AGENT_MAX_TOKENS):
        self.model_name = model_name
        self.max_tokens = min(int(max_tokens or AGENT_MAX_TOKENS), 800)
        keys = get_groq_api_keys()
        self.llm = build_chat_groq(
            model=model_name,
            api_key=keys[0] if keys else None,
            temperature=0.0,
            max_tokens=self.max_tokens,
            model_kwargs={"extra_body": {"reasoning_effort": "low"}},
        )
        self.memory = MemorySaver()
        self.system_prompt = OPERATIONS_AGENT_SYSTEM_PROMPT

    @traceable(name="eventhub_python_agent", run_type="chain")
    def ask(
        self,
        event_id: str,
        query: str,
        thread_id: str = "default_session",
        user_role: str = "coordinator",
        user_id: str = "",
    ) -> dict[str, Any]:
        is_safe, clean_query = GuardrailEngine.guard_agent_input(event_id, query)
        if not is_safe:
            return {
                "answer": clean_query,
                "cached": False,
                "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
                "model": self.model_name,
            }

        role_norm = (user_role or "coordinator").strip().lower()
        cache_k = _cache_key(event_id, role_norm, user_id, clean_query)

        # Check short-TTL Redis cache scoped strictly by event + role + query
        redis_client = None
        try:
            redis_client = get_redis()
            if redis_client:
                cached_raw = redis_client.get(cache_k)
                if cached_raw:
                    cached_obj = json.loads(cached_raw)
                    if cached_obj.get("answer"):
                        return {
                            "answer": cached_obj["answer"],
                            "cached": True,
                            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
                            "model": cached_obj.get("model", self.model_name),
                        }
        except Exception:
            redis_client = None

        scoped_tools = create_scoped_tools(event_id, user_role=role_norm, user_id=user_id)
        scoped_thread = f"{event_id}:{role_norm}:{thread_id}"
        config = {
            "configurable": {"thread_id": scoped_thread},
            "recursion_limit": 8,
            "run_name": "EventHub_Operations_Agent",
            "tags": ["agent", "operations", self.model_name],
            "metadata": {
                "event_id": str(event_id),
                "user_role": role_norm,
                "thread_id": scoped_thread,
            },
        }
        safe_content = clean_query.replace("<user_query>", "").replace("</user_query>", "")
        payload = {"messages": [HumanMessage(content=f"<user_query>\n{safe_content}\n</user_query>")]}

        keys = get_groq_api_keys()
        candidate_llms = (
            [self.llm] + [
                build_chat_groq(
                    model=self.model_name,
                    api_key=k,
                    temperature=0.0,
                    max_tokens=self.max_tokens,
                    model_kwargs={"extra_body": {"reasoning_effort": "low"}},
                )
                for k in keys[1:]
            ]
            if len(keys) > 1
            else [self.llm]
        )

        last_err = None
        for llm_instance in candidate_llms:
            try:
                graph = create_react_agent(
                    model=llm_instance,
                    tools=scoped_tools,
                    checkpointer=self.memory,
                    prompt=self.system_prompt,
                )
                response = graph.invoke(payload, config=config)
                msgs = response.get("messages") or []
                answer = (msgs[-1].content if msgs else "").strip()
                if not answer:
                    raise ValueError("Empty response from AI model")
                usage = _extract_usage(msgs)

                if redis_client and _is_cacheable_answer(answer):
                    try:
                        redis_client.setex(
                            cache_k,
                            AGENT_CACHE_TTL_SEC,
                            json.dumps({"answer": answer, "model": self.model_name}),
                        )
                    except Exception:
                        pass

                return {
                    "answer": answer,
                    "cached": False,
                    "usage": usage,
                    "model": self.model_name,
                }
            except Exception as exc:
                last_err = exc

        raise RuntimeError(f"Operations agent failed across {len(candidate_llms)} LLM key(s): {last_err}")
