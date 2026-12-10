import os
import sys
import hmac
import uuid
import shutil
import tempfile
import threading
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Dict, Any, Optional, List

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from fastapi import FastAPI, APIRouter, UploadFile, File, Form, HTTPException, Header, Depends, status
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from bson import ObjectId
from dotenv import load_dotenv, find_dotenv

load_dotenv(find_dotenv())

from langsmith_config import configure_langsmith
langsmith_enabled = configure_langsmith()

from Rag_services.loader import EventDocumentLoader
from Rag_services.vector_store import QdrantVectorService
from Rag_services.hybrid_retriver import AdvanceEventRAG, get_reranker_model
from agent_services.ai_services import EventOperationsAgent
from agent_services.db_client import get_db
from ai_logger import ai_logger

MAX_PDF_BYTES = 10 * 1024 * 1024


def verify_internal_key(x_internal_key: Optional[str] = Header(None, alias="X-Internal-Key")):
    expected_key = os.getenv("INTERNAL_API_KEY", "")
    if not expected_key or not x_internal_key or not hmac.compare_digest(x_internal_key, expected_key):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unauthorized internal service request"
        )


def _warmup_models():
    """Preload embedding and reranker models in background after startup without blocking /health."""
    try:
        get_qdrant()
        get_reranker_model()
        ai_logger.success("WARMUP", "Embedding and reranker models cached in memory.")
    except Exception as exc:
        ai_logger.error("WARMUP_WARNING", f"Background model warmup skipped: {exc}")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    threading.Thread(target=_warmup_models, daemon=True).start()
    yield


enable_docs = os.getenv("ENABLE_API_DOCS", "false").lower() == "true"

app = FastAPI(
    title="EventHub AI Microservice",
    description="Decoupled AI service powering Student RAG, Document Vectorization, and Operations Agent",
    version="1.0.0",
    docs_url="/docs" if enable_docs else None,
    redoc_url="/redoc" if enable_docs else None,
    openapi_url="/openapi.json" if enable_docs else None,
    lifespan=lifespan,
)

api_router = APIRouter(dependencies=[Depends(verify_internal_key)])

allowed_backend_origins = [
    origin.strip()
    for origin in os.getenv("ALLOWED_BACKEND_ORIGIN", "http://localhost:8000").split(",")
    if origin.strip()
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_backend_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "X-Internal-Key"],
)

qdrant_service = None
operations_agent = None
_qdrant_lock = threading.Lock()
_agent_lock = threading.Lock()


def get_qdrant():
    global qdrant_service
    if qdrant_service is None:
        with _qdrant_lock:
            if qdrant_service is None:
                qdrant_service = QdrantVectorService()
    return qdrant_service


def get_agent():
    global operations_agent
    if operations_agent is None:
        with _agent_lock:
            if operations_agent is None:
                operations_agent = EventOperationsAgent()
    return operations_agent


class SyncEventRequest(BaseModel):
    event_id: Optional[str] = None
    event: Optional[Dict[str, Any]] = None


class SyncTextRequest(BaseModel):
    event_id: str
    text: str
    title: Optional[str] = ""
    doc_type: Optional[str] = "custom"


class RagChatRequest(BaseModel):
    event_id: str
    query: str
    history: Optional[List[Dict[str, str]]] = []


class AgentQueryRequest(BaseModel):
    event_id: str
    query: str
    thread_id: Optional[str] = "default_session"


@app.get("/health")
def health_check():
    return {"status": "ok", "service": "EventHub AI Microservice", "version": "1.0.0"}


@api_router.post("/api/documents/upload-pdf")
async def upload_pdf_document(
    file: UploadFile = File(...),
    event_id: str = Form(...),
    title: Optional[str] = Form(""),
    college_name: Optional[str] = Form("")
):
    safe_original_name = os.path.basename(file.filename or "")
    if not safe_original_name.lower().endswith(".pdf"):
        ai_logger.error("VALIDATION_ERROR", f"Rejected non-PDF file: '{safe_original_name}'")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only PDF documents are accepted for vector indexing."
        )

    ai_logger.header(f"PDF Brochure Ingestion: '{safe_original_name}'")
    ai_logger.info("PDF_INCOMING", f"File: '{safe_original_name}' | Event ID: {event_id} | Title: '{title or safe_original_name}' | College: '{college_name}'")

    temp_dir = tempfile.mkdtemp()
    temp_path = os.path.join(temp_dir, f"{uuid.uuid4().hex}.pdf")

    try:
        total_bytes = 0
        first_chunk = True
        with open(temp_path, "wb") as buffer:
            while True:
                chunk = await file.read(65536)
                if not chunk:
                    break
                if first_chunk:
                    if not chunk.startswith(b"%PDF-"):
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Invalid PDF file signature."
                        )
                    first_chunk = False
                total_bytes += len(chunk)
                if total_bytes > MAX_PDF_BYTES:
                    raise HTTPException(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        detail="PDF exceeds the 10 MB size limit."
                    )
                buffer.write(chunk)

        if first_chunk or total_bytes == 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Uploaded PDF file is empty."
            )

        loader = EventDocumentLoader()
        docs = loader.load_from_pdf(
            file_path=temp_path,
            event_id=event_id,
            title=title or "",
            college_name=college_name or ""
        )

        vector_svc = get_qdrant()
        vector_svc.upsert_documents(docs)

        # Record document metadata in database
        try:
            db = get_db()
            inserted_res = db.event_documents.insert_one({
                "eventId": str(event_id),
                "filename": safe_original_name,
                "title": title or safe_original_name,
                "collegeName": college_name or "",
                "chunksCount": len(docs),
                "uploadedAt": datetime.now(timezone.utc).isoformat(),
                "status": "indexed"
            })
            ai_logger.mongo("event_documents", str(inserted_res.inserted_id), status="indexed")
        except Exception as db_err:
            ai_logger.error("MONGO_LOG_WARNING", f"Failed to log document metadata: {db_err}")

        ai_logger.success("PDF_INGESTION_COMPLETE", f"Successfully chunked, vectorized, and indexed {len(docs)} chunk(s) from '{safe_original_name}' in Qdrant & MongoDB!")

        return {
            "success": True,
            "event_id": event_id,
            "filename": safe_original_name,
            "chunks_indexed": len(docs),
            "message": f"Successfully vectorized {len(docs)} chunks from '{safe_original_name}'."
        }
    except HTTPException:
        raise
    except Exception as e:
        ai_logger.error("PDF_INGESTION_FAILED", f"Failed processing '{safe_original_name}'", e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to process and vectorize PDF."
        )
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


@api_router.post("/api/documents/sync-event")
def sync_event_to_vector_store(payload: SyncEventRequest):
    event_data = payload.event
    event_id = payload.event_id

    if not event_data and event_id:
        db = get_db()
        try:
            event_data = db.events.find_one({"_id": ObjectId(event_id)})
        except Exception:
            raise HTTPException(status_code=400, detail="Invalid event ID")

    if not event_data:
        raise HTTPException(status_code=400, detail="Either 'event' object or valid 'event_id' must be provided")

    try:
        loader = EventDocumentLoader()
        docs = loader.load_from_dict(event_data)

        vector_svc = get_qdrant()
        vector_svc.upsert_documents(docs)

        resolved_id = str(event_data.get("_id") or event_id)
        return {
            "success": True,
            "event_id": resolved_id,
            "chunks_indexed": len(docs),
            "message": f"Successfully indexed event '{event_data.get('title', 'Event')}' into Qdrant."
        }
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to sync event to vector store: {str(e)}"
        )


@api_router.post("/api/documents/sync-text")
def sync_text_notice(payload: SyncTextRequest):
    try:
        loader = EventDocumentLoader()
        docs = loader.load_from_text(
            text=payload.text,
            event_id=payload.event_id,
            title=payload.title or "",
            doc_type=payload.doc_type or "custom"
        )

        vector_svc = get_qdrant()
        vector_svc.upsert_documents(docs)

        # Record event-day notice in database
        try:
            db = get_db()
            db.event_notices.insert_one({
                "eventId": str(payload.event_id),
                "title": payload.title or "Event Day Update",
                "text": payload.text,
                "docType": payload.doc_type or "notice",
                "chunksCount": len(docs),
                "createdAt": datetime.now(timezone.utc).isoformat(),
                "status": "synced"
            })
        except Exception as db_err:
            print(f"[Warning] Failed to log notice record: {db_err}")

        return {
            "success": True,
            "event_id": payload.event_id,
            "chunks_indexed": len(docs),
            "message": "Notice vectorized and stored in Qdrant."
        }
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to index notice text: {str(e)}"
        )


@api_router.get("/api/documents/list/{event_id}")
def list_event_documents_and_notices(event_id: str):
    try:
        db = get_db()
        docs = list(db.event_documents.find({"eventId": str(event_id)}, {"_id": 0}).sort("uploadedAt", -1))
        notices = list(db.event_notices.find({"eventId": str(event_id)}, {"_id": 0}).sort("createdAt", -1))
        return {
            "success": True,
            "event_id": event_id,
            "documents": docs,
            "notices": notices
        }
    except Exception as e:
        return {
            "success": False,
            "event_id": event_id,
            "documents": [],
            "notices": [],
            "error": str(e)
        }


@api_router.post("/api/rag/chat")
def student_rag_chat(payload: RagChatRequest):
    ai_logger.header("Student RAG Chat Request")
    ai_logger.info("CHAT_QUERY", f"Event ID: {payload.event_id} | User Query: \"{payload.query}\"")
    try:
        rag = AdvanceEventRAG.from_event_id(payload.event_id, qdrant_service=get_qdrant())
        if not rag:
            ai_logger.error("RAG_NOT_FOUND", f"Event '{payload.event_id}' not found in database")
            raise HTTPException(status_code=404, detail=f"Event '{payload.event_id}' not found")

        answer = rag.ask(payload.query, history=payload.history or [])
        ai_logger.success("RAG_ANSWER_READY", f"Generated answer for Event {payload.event_id} ({len(answer)} chars)")
        return {
            "success": True,
            "event_id": payload.event_id,
            "answer": answer
        }
    except HTTPException:
        raise
    except Exception as e:
        ai_logger.error("RAG_ERROR", f"Error executing RAG pipeline for query '{payload.query}'", e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"RAG execution error: {str(e)}"
        )


@api_router.post("/api/agent/query")
def coordinator_agent_query(payload: AgentQueryRequest):
    try:
        agent = get_agent()
        answer = agent.ask(
            event_id=payload.event_id,
            query=payload.query,
            thread_id=payload.thread_id or "default_session"
        )
        return {
            "success": True,
            "event_id": payload.event_id,
            "answer": answer
        }
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Agent execution error: {str(e)}"
        )


app.include_router(api_router)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(
        "main:app",
        host=os.getenv("PYTHON_AI_HOST", "127.0.0.1"),
        port=int(os.getenv("PYTHON_AI_PORT", "8001")),
        reload=False
    )
