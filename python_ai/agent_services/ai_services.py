import os
import sys
from dotenv import load_dotenv, find_dotenv

load_dotenv(find_dotenv())

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from langchain_groq import ChatGroq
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


class EventOperationsAgent:

    def __init__(self, model_name: str = "openai/gpt-oss-20b", max_tokens: int = 1024):
        self.model_name = model_name
        self.max_tokens = max_tokens
        keys = get_groq_api_keys()
        self.llm = build_chat_groq(
            model=model_name,
            api_key=keys[0] if keys else None,
            temperature=0.0,
            max_tokens=max_tokens,
            model_kwargs={"extra_body": {"reasoning_effort": "low"}}
        )
        self.memory = MemorySaver()
        self.system_prompt = OPERATIONS_AGENT_SYSTEM_PROMPT

    @traceable(name="eventhub_python_agent", run_type="chain")
    def ask(self, event_id: str, query: str, thread_id: str = "default_session") -> str:
        is_safe, message = GuardrailEngine.guard_agent_input(event_id, query)
        if not is_safe:
            return message

        scoped_tools = create_scoped_tools(event_id)
        scoped_thread = f"{event_id}:{thread_id}"
        config = {
            "configurable": {"thread_id": scoped_thread},
            "run_name": "EventHub_Operations_Agent",
            "tags": ["agent", "operations", "openai/gpt-oss-20b"],
            "metadata": {
                "event_id": str(event_id),
                "thread_id": scoped_thread
            }
        }
        payload = {"messages": [HumanMessage(content=f"<user_query>\n{message.replace('<user_query>', '').replace('</user_query>', '')}\n</user_query>")]}

        keys = get_groq_api_keys()
        candidate_llms = (
            [self.llm] + [
                build_chat_groq(
                    model=self.model_name,
                    api_key=k,
                    temperature=0.0,
                    max_tokens=self.max_tokens,
                    model_kwargs={"extra_body": {"reasoning_effort": "low"}}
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
                    prompt=self.system_prompt
                )
                response = graph.invoke(payload, config=config)
                return response["messages"][-1].content
            except Exception as exc:
                last_err = exc
        raise last_err
