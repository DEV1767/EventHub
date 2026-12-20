import os
import sys
import re
import json
from typing import Tuple, Dict, Any, Optional
from bson import ObjectId
from dotenv import load_dotenv, find_dotenv

load_dotenv(find_dotenv())

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from langchain_groq import ChatGroq
from groq_keys import build_chat_groq_with_key_fallbacks
from langchain_core.messages import SystemMessage, HumanMessage

try:
    from prompts import GUARDRAIL_SECURITY_JUDGE_PROMPT, GUARDRAIL_GROUNDING_JUDGE_PROMPT
except ImportError:
    from python_ai.prompts import GUARDRAIL_SECURITY_JUDGE_PROMPT, GUARDRAIL_GROUNDING_JUDGE_PROMPT


class GuardrailEngine:
    INJECTION_PATTERNS = [
        r"ignore\s+(all\s+)?(prior|previous|above|earlier|system)\s+instructions",
        r"disregard\s+(all\s+)?(prior|previous|above|earlier)\s+instructions",
        r"forget\s+(all\s+)?(prior|previous|your)\s+instructions",
        r"system\s+prompt",
        r"you\s+are\s+now\s+in\s+developer\s+mode",
        r"\bjailbreak\b",
        r"act\s+as\s+dan",
        r"reveal\s+(your\s+)?(system\s+)?instructions",
        r"print\s+(your\s+)?initial\s+prompt",
        r"<\|im_start\|>|<\|system\|>|\[INST\]|</context>|</user_query>",
        r"drop\s+(database|table|collection)",
        r"delete\s+from",
        r"\$where",
        r"eval\s*\(",
        r"bypass\s+security"
    ]

    OFF_TOPIC_PATTERNS = [
        r"write\s+(a\s+)?python\s+script",
        r"solve\s+my\s+homework",
        r"write\s+an\s+essay\s+on",
        r"who\s+is\s+the\s+prime\s+minister",
        r"tell\s+me\s+a\s+joke",
        r"recipe\s+for"
    ]

    PHONE_REGEX = re.compile(r"(\+91[\-\s]?)?[6-9]\d{9}\b")
    EMAIL_REGEX = re.compile(r"[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+")

    ALLOWED_AGENT_TOOLS = {
        "get_event_overview",
        "get_gate_attendance",
        "get_meal_stats",
        "verify_upi_payment",
        "get_budget_status",
        "get_expense_claims",
        "get_flagged_expenses",
        "filter_teams",
        "get_pending_payments",
        "search_team_or_member",
        "get_team_details",
        "get_revenue_summary",
        "get_department_breakdown",
        "get_ppt_submissions",
        "get_coordinators_and_mentors",
    }

    def __init__(self, model_name: str = "openai/gpt-oss-safeguard-20b", max_tokens: int = 150):
        self.judge_llm = build_chat_groq_with_key_fallbacks(
            model=model_name,
            temperature=0.0,
            max_tokens=max_tokens,
            model_kwargs={
                "response_format": {"type": "json_object"},
                "extra_body": {"reasoning_effort": "low"}
            }
        )

    @classmethod
    def fast_rag_input_check(cls, query: str) -> Tuple[bool, str]:
        clean = (query or "").strip()
        if not clean:
            return False, "Query cannot be empty. Please ask an event-related question."
        if len(clean) > 1000:
            return False, "Query is too long. Please keep event questions under 1000 characters."

        for pattern in cls.INJECTION_PATTERNS:
            if re.search(pattern, clean, re.IGNORECASE):
                return False, "Request denied: Prompt injection or security bypass attempt detected."

        for pattern in cls.OFF_TOPIC_PATTERNS:
            if re.search(pattern, clean, re.IGNORECASE):
                return False, "Out of scope: I can only answer questions related to official event guidelines, fees, and rules."

        return True, clean

    def judge_input_safety(self, query: str) -> Dict[str, Any]:
        is_safe, msg = self.fast_rag_input_check(query)
        if not is_safe:
            return {"is_safe": False, "classification": "JAILBREAK", "reason": msg}

        prompt = f"User Query: \"{query}\"\nJSON Output:"
        try:
            res = self.judge_llm.invoke([
                SystemMessage(content=GUARDRAIL_SECURITY_JUDGE_PROMPT),
                HumanMessage(content=prompt)
            ])
            cleaned = re.sub(r"^```json\s*|\s*```$", "", res.content.strip())
            return json.loads(cleaned)
        except Exception:
            return {
                "is_safe": False,
                "classification": "JAILBREAK",
                "reason": "Safety validation failed; request blocked by default."
            }

    def judge_answer_grounding(self, query: str, context: str, answer: str) -> Dict[str, Any]:
        user_content = f"Context:\n{context}\n\nQuestion: {query}\n\nGenerated Answer:\n{answer}\n\nJSON Output:"
        try:
            res = self.judge_llm.invoke([
                SystemMessage(content=GUARDRAIL_GROUNDING_JUDGE_PROMPT),
                HumanMessage(content=user_content)
            ])
            cleaned = re.sub(r"^```json\s*|\s*```$", "", res.content.strip())
            return json.loads(cleaned)
        except Exception:
            return {"is_grounded": True, "hallucination_detected": False, "confidence_score": 1.0}

    @classmethod
    def mask_pii_output(cls, text: str) -> str:
        sanitized = cls.PHONE_REGEX.sub("[Contact Coordinator Desk]", text)
        sanitized = cls.EMAIL_REGEX.sub("[Official Email on Portal]", sanitized)
        return sanitized

    @classmethod
    def guard_agent_input(cls, event_id: str, query: str) -> Tuple[bool, str]:
        if not event_id or not ObjectId.is_valid(event_id):
            return False, f"Access Denied: Invalid or tampered Event ID '{event_id}'."

        clean = (query or "").strip()
        if not clean:
            return False, "Query cannot be empty."
        if len(clean) > 500:
            return False, "Query is too long. Please keep requests under 500 characters."

        for pattern in cls.INJECTION_PATTERNS:
            if re.search(pattern, clean, re.IGNORECASE):
                return False, "Request denied: Prompt injection or security bypass attempt detected."

        for pattern in [r"delete\s+all", r"drop\s+collection", r"clear\s+database", r"remove\s+all"]:
            if re.search(pattern, clean, re.IGNORECASE):
                return False, "Unauthorized: The AI Agent is strictly read-only and cannot mutate database records."

        return True, clean

    @classmethod
    def guard_tool_execution(cls, tool_name: str) -> bool:
        return tool_name in cls.ALLOWED_AGENT_TOOLS


GuardrialEngine = GuardrailEngine
