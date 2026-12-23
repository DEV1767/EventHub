import os
import re
import sys
import threading
from dotenv import load_dotenv, find_dotenv

load_dotenv(find_dotenv())

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from langchain_community.retrievers import BM25Retriever
try:
    from langchain.retrievers import EnsembleRetriever, ContextualCompressionRetriever
    from langchain.retrievers.document_compressors import CrossEncoderReranker
except (ImportError, ModuleNotFoundError):
    from langchain_classic.retrievers import EnsembleRetriever, ContextualCompressionRetriever
    from langchain_classic.retrievers.document_compressors import CrossEncoderReranker

from langchain_community.cross_encoders import HuggingFaceCrossEncoder
from langchain_core.messages import SystemMessage, HumanMessage
from langchain_core.output_parsers import StrOutputParser
from langchain_groq import ChatGroq
from groq_keys import build_chat_groq_with_key_fallbacks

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
    from prompts import EVENT_RAG_PROMPT_TEMPLATE, EVENT_RAG_EMPTY_CONTEXT_FALLBACK
except ImportError:
    from python_ai.prompts import EVENT_RAG_PROMPT_TEMPLATE, EVENT_RAG_EMPTY_CONTEXT_FALLBACK


_reranker_model = None
_reranker_lock = threading.Lock()


def get_reranker_model():
    """Return a cached singleton HuggingFaceCrossEncoder to avoid reloading ~1.1GB per request."""
    global _reranker_model
    if _reranker_model is None:
        with _reranker_lock:
            if _reranker_model is None:
                _reranker_model = HuggingFaceCrossEncoder(
                    model_name="BAAI/bge-reranker-base",
                    model_kwargs={"device": "cpu"}
                )
    return _reranker_model


class AdvanceEventRAG:
    
    def __init__(self, documents, qdrant_retriever):
        self.bm25_retriever = BM25Retriever.from_documents(documents)
        self.bm25_retriever.k = 5

        self.qdrant_retriever = qdrant_retriever
        self.qdrant_retriever.search_kwargs = {"k": 5}

        self.ensemble_retriever = EnsembleRetriever(
            retrievers=[self.bm25_retriever, self.qdrant_retriever],
            weights=[0.5, 0.5]
        )

        reranker_model = get_reranker_model()
        compressor = CrossEncoderReranker(model=reranker_model, top_n=3)

        self.final_retriever = ContextualCompressionRetriever(
            base_compressor=compressor,
            base_retriever=self.ensemble_retriever
        )

        primary_model = os.getenv("GROQ_RAG_MODEL", "openai/gpt-oss-20b")
        fallback_model = os.getenv("GROQ_FALLBACK_MODEL", "openai/gpt-oss-120b")
        secondary_fallback = os.getenv("GROQ_FALLBACK_MODEL_2", "qwen/qwen3.8-27b")

        self.llm = build_chat_groq_with_key_fallbacks(
            model=primary_model,
            temperature=0.1,
            max_tokens=512,
            model_kwargs={"extra_body": {"reasoning_effort": "low"}}
        )
        fallback_models = [
            m for m in [fallback_model, secondary_fallback]
            if m and m != primary_model
        ]
        # Preserve order while deduplicating
        unique_fallbacks = list(dict.fromkeys(fallback_models))
        self.fallback_llms = [
            (
                m,
                build_chat_groq_with_key_fallbacks(
                    model=m,
                    temperature=0.1,
                    max_tokens=512,
                    model_kwargs={"extra_body": {"reasoning_effort": "low"}}
                )
            )
            for m in unique_fallbacks
        ]

    @classmethod
    def from_event_id(cls, event_id: str, qdrant_service=None):
        from agent_services.db_client import get_db
        from Rag_services.loader import EventDocumentLoader
        from qdrant_client import models
        from bson import ObjectId

        db = get_db()
        try:
            e_oid = ObjectId(event_id)
        except Exception:
            return None

        event = db.events.find_one({"_id": e_oid})
        if not event:
            return None

        loader = EventDocumentLoader()
        docs = loader.load_from_dict(event)

        # Retrieve any live event-day notices stored for this event
        try:
            notices = list(db.event_notices.find({"eventId": str(event_id)}).sort("createdAt", -1))
            for notice in notices:
                notice_text = f"Live Announcement ({notice.get('title', 'Event Update')}): {notice.get('text', '')}"
                notice_docs = loader.load_from_text(
                    text=notice_text,
                    event_id=str(event_id),
                    title=notice.get("title", "Live Announcement"),
                    doc_type="event_day_notice"
                )
                docs.extend(notice_docs)
        except Exception:
            pass

        if qdrant_service is None:
            from Rag_services.vector_store import QdrantVectorService
            qdrant_service = QdrantVectorService()

        scoped_retriever = qdrant_service.vector_store.as_retriever(
            search_kwargs={
                "k": 5,
                "filter": models.Filter(
                    must=[
                        models.FieldCondition(
                            key="metadata.event_id",
                            match=models.MatchValue(value=str(event_id))
                        )
                    ]
                )
            }
        )

        instance = cls(documents=docs, qdrant_retriever=scoped_retriever)
        instance.event_title = event.get("title", "Event")
        instance.event_id = str(event_id)
        return instance

    @traceable(name="eventhub_python_rag", run_type="chain")
    def ask(self, query: str, event_title: str = "", history: list | None = None) -> str:
        if not event_title and hasattr(self, "event_title"):
            event_title = self.event_title

        normalized = re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", (query or "").strip().lower())).strip()
        scope_label = f" for {event_title}" if event_title else ""
        if re.fullmatch(r"(h+i+|h+e+y+|h+e+l+o+|h+l+o+|hola|namaste|sup|yo|good\s*(morning|afternoon|evening|night)|gm|ge|gn)(\s+(there|assistant|bot|ai|bro|sir|mam|maam|team))?", normalized):
            return f"Hi! I'm your EventHub Assistant{scope_label}. Ask me anything about the schedule, venue, gate entry, rules, registration fee, prizes, or deadlines!"
        if re.fullmatch(r"(?:(?:ok|okay|okk+|yes|yeah|yep|sure|alright|got\s+it|cool|nice|great|awesome)\s+)?(?:thanks?|thank\s+(?:you|u)|thx|tysm|ty)|(?:ok|okay|okk+|got\s+it|cool|nice|great|awesome|alright)", normalized):
            return f"You're welcome! Let me know if you need any more details{scope_label}."
        if re.fullmatch(r"(?:(?:ok|okay|okk+|alright|sure|cool|nice|great|thanks?|thank\s+(?:you|u)|thx)\s+)*(?:bye+|good\s*bye|see\s+(?:you|u)(?:\s+soon|\s+later)?|cya|take\s+care)", normalized):
            return f"Goodbye! Feel free to open this chat anytime if you have more questions{scope_label}."

        is_safe, message = GuardrailEngine.fast_rag_input_check(query)
        if not is_safe:
            return message

        trace_config = {
            "run_name": "EventHub_Python_RAG",
            "tags": ["rag", "student-chat", "openai/gpt-oss-20b"],
            "metadata": {
                "event_id": getattr(self, "event_id", ""),
                "event_title": event_title
            }
        }

        clean_history = []
        if isinstance(history, list):
            for item in history[-4:]:
                if isinstance(item, dict) and item.get("role") in ("user", "assistant") and isinstance(item.get("content"), str):
                    cleaned_text = re.sub(r"</?(?:conversation_history|context|user_query)>", "", item["content"]).strip()[:280]
                    if cleaned_text:
                        clean_history.append({"role": item["role"], "content": cleaned_text})

        retrieval_query = query
        if clean_history and len(query.split()) <= 4:
            last_user = next((m["content"] for m in reversed(clean_history) if m["role"] == "user"), "")
            if last_user:
                retrieval_query = f"{last_user} {query}"

        relevant_docs = self.final_retriever.invoke(retrieval_query, config=trace_config)
        if not relevant_docs:
            return EVENT_RAG_EMPTY_CONTEXT_FALLBACK

        context = "\n\n".join([doc.page_content for doc in relevant_docs])
        safe_context = context.replace("<context>", "").replace("</context>", "")
        safe_query = message.replace("<user_query>", "").replace("</user_query>", "")
        history_block = ""
        if clean_history:
            hist_lines = [
                f"{'User' if m['role'] == 'user' else 'Assistant'}: {m['content']}"
                for m in clean_history
            ]
            history_block = "<conversation_history>\n" + "\n".join(hist_lines) + "\n</conversation_history>\n\n"

        system_msg = EVENT_RAG_PROMPT_TEMPLATE.format(event_title=event_title)
        human_msg = f"{history_block}<context>\n{safe_context}\n</context>\n\n<user_query>\n{safe_query}\n</user_query>"
        messages = [
            SystemMessage(content=system_msg),
            HumanMessage(content=human_msg)
        ]
        try:
            raw_msg = self.llm.invoke(messages, config=trace_config)
        except Exception as primary_err:
            if not self.fallback_llms:
                raise primary_err
            raw_msg = None
            last_err = primary_err
            for fb_model, fb_llm in self.fallback_llms:
                try:
                    ai_logger.info("RAG_FALLBACK_LLM", f"Previous LLM failed ({last_err}); retrying with fallback model '{fb_model}'")
                    raw_msg = fb_llm.invoke(messages, config=trace_config)
                    break
                except Exception as fb_err:
                    last_err = fb_err
            if raw_msg is None:
                raise last_err
        raw_answer = raw_msg.content if hasattr(raw_msg, "content") else str(raw_msg)

        return GuardrailEngine.mask_pii_output(raw_answer)

    def ask_stream(self, query: str, event_title: str = "", history: list | None = None):
        """Yield structured SSE dicts: status, delta tokens, and final masked done payload."""
        if not event_title and hasattr(self, "event_title"):
            event_title = self.event_title

        normalized = re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", (query or "").strip().lower())).strip()
        scope_label = f" for {event_title}" if event_title else ""

        def _emit_instant(text: str):
            yield {"type": "delta", "text": text}
            yield {"type": "done", "answer": text, "model": "deterministic"}

        if re.fullmatch(r"(h+i+|h+e+y+|h+e+l+o+|h+l+o+|hola|namaste|sup|yo|good\s*(morning|afternoon|evening|night)|gm|ge|gn)(\s+(there|assistant|bot|ai|bro|sir|mam|maam|team))?", normalized):
            yield from _emit_instant(f"Hi! I'm your EventHub Assistant{scope_label}. Ask me anything about the schedule, venue, gate entry, rules, registration fee, prizes, or deadlines!")
            return
        if re.fullmatch(r"(?:(?:ok|okay|okk+|yes|yeah|yep|sure|alright|got\s+it|cool|nice|great|awesome)\s+)?(?:thanks?|thank\s+(?:you|u)|thx|tysm|ty)|(?:ok|okay|okk+|got\s+it|cool|nice|great|awesome|alright)", normalized):
            yield from _emit_instant(f"You're welcome! Let me know if you need any more details{scope_label}.")
            return
        if re.fullmatch(r"(?:(?:ok|okay|okk+|alright|sure|cool|nice|great|thanks?|thank\s+(?:you|u)|thx)\s+)*(?:bye+|good\s*bye|see\s+(?:you|u)(?:\s+soon|\s+later)?|cya|take\s+care)", normalized):
            yield from _emit_instant(f"Goodbye! Feel free to open this chat anytime if you have more questions{scope_label}.")
            return

        is_safe, message = GuardrailEngine.fast_rag_input_check(query)
        if not is_safe:
            yield from _emit_instant(message)
            return

        yield {"type": "status", "text": "Searching rulebook..."}

        trace_config = {
            "run_name": "EventHub_Python_RAG_Stream",
            "tags": ["rag", "student-chat", "stream"],
            "metadata": {
                "event_id": getattr(self, "event_id", ""),
                "event_title": event_title
            }
        }

        clean_history = []
        if isinstance(history, list):
            for item in history[-4:]:
                if isinstance(item, dict) and item.get("role") in ("user", "assistant") and isinstance(item.get("content"), str):
                    cleaned_text = re.sub(r"</?(?:conversation_history|context|user_query)>", "", item["content"]).strip()[:280]
                    if cleaned_text:
                        clean_history.append({"role": item["role"], "content": cleaned_text})

        retrieval_query = query
        if clean_history and len(query.split()) <= 4:
            last_user = next((m["content"] for m in reversed(clean_history) if m["role"] == "user"), "")
            if last_user:
                retrieval_query = f"{last_user} {query}"

        relevant_docs = self.final_retriever.invoke(retrieval_query, config=trace_config)
        if not relevant_docs:
            yield from _emit_instant(EVENT_RAG_EMPTY_CONTEXT_FALLBACK)
            return

        context = "\n\n".join([doc.page_content for doc in relevant_docs])
        safe_context = context.replace("<context>", "").replace("</context>", "")
        safe_query = message.replace("<user_query>", "").replace("</user_query>", "")
        history_block = ""
        if clean_history:
            hist_lines = [
                f"{'User' if m['role'] == 'user' else 'Assistant'}: {m['content']}"
                for m in clean_history
            ]
            history_block = "<conversation_history>\n" + "\n".join(hist_lines) + "\n</conversation_history>\n\n"

        system_msg = EVENT_RAG_PROMPT_TEMPLATE.format(event_title=event_title)
        human_msg = f"{history_block}<context>\n{safe_context}\n</context>\n\n<user_query>\n{safe_query}\n</user_query>"
        messages = [
            SystemMessage(content=system_msg),
            HumanMessage(content=human_msg)
        ]

        yield {"type": "status", "text": "Generating answer..."}

        primary_model = os.getenv("GROQ_RAG_MODEL", "openai/gpt-oss-20b")
        candidates = [(primary_model, self.llm)] + list(self.fallback_llms or [])
        last_err = None
        for model_name, llm_instance in candidates:
            emitted_any = False
            chunks = []
            try:
                for chunk in llm_instance.stream(messages, config=trace_config):
                    token = chunk.content if hasattr(chunk, "content") else str(chunk)
                    if isinstance(token, list):
                        token = "".join(
                            part.get("text", "") if isinstance(part, dict) else str(part)
                            for part in token
                        )
                    if token:
                        emitted_any = True
                        chunks.append(token)
                        yield {"type": "delta", "text": token}
                full_answer = GuardrailEngine.mask_pii_output("".join(chunks))
                yield {"type": "done", "answer": full_answer, "model": model_name}
                return
            except Exception as exc:
                last_err = exc
                if emitted_any:
                    # Partial response already sent; finalize gracefully instead of mixing fallback text
                    full_answer = GuardrailEngine.mask_pii_output("".join(chunks))
                    yield {"type": "done", "answer": full_answer, "model": model_name}
                    return
                ai_logger.info("RAG_STREAM_FALLBACK", f"Model '{model_name}' failed before streaming ({exc}); trying next fallback")

        raise last_err if last_err else RuntimeError("All LLM providers failed during RAG stream")
