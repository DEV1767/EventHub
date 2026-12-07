import os
import sys
import hmac

# Disable Gradio SSR before importing gradio so FastAPI/Uvicorn binds cleanly to port 7860
os.environ["GRADIO_SSR_MODE"] = "false"

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

# Import spaces first on Hugging Face ZeroGPU so CUDA/Gradio hooks initialize before torch/main
try:
    import spaces
except ImportError:
    class _SpacesFallback:
        @staticmethod
        def GPU(*args, **kwargs):
            if len(args) == 1 and callable(args[0]) and not kwargs:
                return args[0]
            return lambda fn: fn

    spaces = _SpacesFallback()

import gradio as gr
import uvicorn

from main import app as fastapi_app, get_qdrant
from Rag_services.hybrid_retriver import AdvanceEventRAG


def _is_valid_key(provided_key: str) -> bool:
    expected = os.getenv("INTERNAL_API_KEY", "")
    return bool(expected and provided_key and hmac.compare_digest(provided_key.strip(), expected))


def check_service_status():
    configured = {
        "MONGO_URL": bool(os.getenv("MONGO_URL")),
        "QDRANT_URL": bool(os.getenv("QDRANT_URL")),
        "GROQ_API_KEY": bool(os.getenv("GROQ_API_KEY")),
        "INTERNAL_API_KEY": bool(os.getenv("INTERNAL_API_KEY")),
    }
    missing = [k for k, ok in configured.items() if not ok]
    if missing:
        return f"Running (Missing secrets: {', '.join(missing)})"
    return "Online - All AI environment secrets configured"


@spaces.GPU(duration=60)
def test_rag_query(internal_key: str, event_id: str, query: str):
    if not _is_valid_key(internal_key):
        return "Unauthorized: Provide the valid INTERNAL_API_KEY configured in Space Secrets."
    if not event_id.strip() or not query.strip():
        return "Please enter both an Event ID and a question."
    try:
        rag = AdvanceEventRAG.from_event_id(event_id.strip(), qdrant_service=get_qdrant())
        if not rag:
            return f"Event '{event_id.strip()}' not found in MongoDB."
        return rag.ask(query.strip())
    except Exception as exc:
        return f"RAG execution error: {exc}"


with gr.Blocks(title="EventHub AI Microservice") as demo:
    gr.Markdown(
        "# EventHub AI Microservice\n"
        "FastAPI + LangChain + Qdrant (`BAAI/bge-small-en-v1.5`, `BAAI/bge-reranker-base`) + Groq (`openai/gpt-oss-20b`).\n\n"
        "Your Node.js backend connects directly to the `/api/*` endpoints on this Space URL using `X-Internal-Key`."
    )

    with gr.Tab("Status & Endpoints"):
        status_box = gr.Textbox(label="Service Status", value=check_service_status, interactive=False)
        refresh_btn = gr.Button("Refresh Status")
        refresh_btn.click(fn=check_service_status, outputs=status_box)
        gr.Markdown(
            "### Protected API Endpoints (require `X-Internal-Key` header)\n"
            "- `GET /health` (public health check)\n"
            "- `POST /api/rag/chat`\n"
            "- `POST /api/documents/upload-pdf`\n"
            "- `POST /api/documents/sync-event`\n"
            "- `POST /api/documents/sync-text`\n"
            "- `GET /api/documents/list/{event_id}`\n"
            "- `POST /api/agent/query`"
        )

    with gr.Tab("Test RAG (Internal Key Required)"):
        key_input = gr.Textbox(label="INTERNAL_API_KEY", type="password", placeholder="Enter Space INTERNAL_API_KEY")
        event_input = gr.Textbox(label="Event ID", placeholder="MongoDB Event ObjectId")
        query_input = gr.Textbox(label="Question", placeholder="What is the event schedule and venue?")
        run_btn = gr.Button("Run RAG Query", variant="primary")
        answer_box = gr.Textbox(label="Answer", lines=6)
        run_btn.click(fn=test_rag_query, inputs=[key_input, event_input, query_input], outputs=answer_box)


# Mount Gradio UI at root with ssr_mode=False so Uvicorn owns port 7860 cleanly
app = gr.mount_gradio_app(fastapi_app, demo, path="/", ssr_mode=False)


if __name__ == "__main__":
    port = int(os.getenv("PORT", os.getenv("GRADIO_SERVER_PORT", "7860")))
    uvicorn.run(app, host="0.0.0.0", port=port)
