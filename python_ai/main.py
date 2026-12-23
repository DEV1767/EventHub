import os
import sys
import hmac
import time
import uuid
import shutil
import tempfile
import threading
from urllib.parse import urlparse
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Dict, Any, Optional, List

import httpx

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

import json
from fastapi import FastAPI, APIRouter, UploadFile, File, Form, HTTPException, Header, Depends, status
from fastapi.responses import StreamingResponse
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
MAX_BILL_BYTES = 15 * 1024 * 1024
ALLOWED_BILL_HOSTS = {
    h.strip().lower()
    for h in os.getenv("ALLOWED_BILL_HOSTS", "res.cloudinary.com,api.cloudinary.com").split(",")
    if h.strip()
}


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
    user_role: Optional[str] = "coordinator"
    user_id: Optional[str] = ""


class EmbedRequest(BaseModel):
    text: str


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

        # MongoDB `event_documents` metadata (uploader, chunks) is written once by Node backend.
        ai_logger.success("PDF_INGESTION_COMPLETE", f"Successfully chunked, vectorized, and indexed {len(docs)} chunk(s) from '{safe_original_name}' in Qdrant!")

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

        # MongoDB `event_notices` record (author, priority, timestamp) is written once by Node backend.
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


@api_router.post("/api/rag/chat/stream")
def student_rag_chat_stream(payload: RagChatRequest):
    ai_logger.header("Student RAG Chat Stream Request")
    ai_logger.info("CHAT_STREAM_QUERY", f"Event ID: {payload.event_id} | User Query: \"{payload.query}\"")

    def event_stream():
        try:
            yield f"data: {json.dumps({'type': 'status', 'text': 'Thinking...'})}\n\n"
            rag = AdvanceEventRAG.from_event_id(payload.event_id, qdrant_service=get_qdrant())
            if not rag:
                yield f"data: {json.dumps({'type': 'error', 'message': 'Event not found'})}\n\n"
                return

            for event in rag.ask_stream(payload.query, history=payload.history or []):
                yield f"data: {json.dumps(event)}\n\n"
        except Exception as e:
            ai_logger.error("RAG_STREAM_ERROR", f"Error streaming RAG for query '{payload.query}'", e)
            yield f"data: {json.dumps({'type': 'error', 'message': str(e)})}\n\n"

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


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


@api_router.post("/api/embed")
def embed_text_vector(payload: EmbedRequest):
    try:
        vec = get_qdrant().embeddings.embed_query(payload.text)
        return {"success": True, "dimensions": len(vec), "embedding": vec}
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Embedding error: {str(e)}"
        )


@api_router.post("/api/agent/query")
def coordinator_agent_query(payload: AgentQueryRequest):
    try:
        agent = get_agent()
        res = agent.ask(
            event_id=payload.event_id,
            query=payload.query,
            thread_id=payload.thread_id or "default_session",
            user_role=payload.user_role or "coordinator",
            user_id=payload.user_id or "",
        )
        if isinstance(res, dict):
            return {
                "success": True,
                "event_id": payload.event_id,
                "answer": res.get("answer", ""),
                "cached": bool(res.get("cached", False)),
                "usage": res.get("usage") or {},
                "model": res.get("model") or "",
            }
        return {
            "success": True,
            "event_id": payload.event_id,
            "answer": str(res),
            "cached": False,
            "usage": {},
            "model": "",
        }
    except Exception as e:
        ai_logger.error("AGENT_ERROR", "Operations agent execution error", e)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Operations Assistant is temporarily unavailable. Please try again in a moment."
        )


def _fetch_bill_bytes_from_url(bill_url: str) -> bytes:
    parsed = urlparse(bill_url.strip())
    if parsed.scheme.lower() != "https" or not parsed.hostname:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only HTTPS bill URLs are permitted."
        )
    host = parsed.hostname.lower()
    if host not in ALLOWED_BILL_HOSTS and not any(host.endswith(f".{allowed}") for allowed in ALLOWED_BILL_HOSTS):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Bill URL host '{host}' is not allowlisted."
        )

    chunks: List[bytes] = []
    total = 0
    with httpx.Client(timeout=20.0, follow_redirects=False) as client:
        with client.stream("GET", bill_url.strip()) as resp:
            if resp.status_code != 200:
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail=f"Unable to fetch bill from storage (HTTP {resp.status_code})."
                )
            for chunk in resp.iter_bytes(65536):
                total += len(chunk)
                if total > MAX_BILL_BYTES:
                    raise HTTPException(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        detail="Bill exceeds the 15 MB size limit."
                    )
                chunks.append(chunk)
    return b"".join(chunks)


@api_router.post("/api/ocr/bill-correctness")
async def analyze_bill_correctness(
    file: Optional[UploadFile] = File(None),
    bill_url: Optional[str] = Form(None),
    event_id: Optional[str] = Form(None),
    expense_id: Optional[str] = Form(None),
    requested_amount: Optional[float] = Form(None),
):
    """Extract bill fields, check math/GSTIN/consistency, score 0-100%, and check fuzzy duplicates."""
    t_start = time.perf_counter()
    try:
        from bill_correctness import (
            build_expense_invoice_details,
            compare_bill_similarity,
            extract_bill_text_with_meta,
            score_bill_correctness,
        )
    except ImportError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"OCR bill correctness dependencies are not installed: {exc}"
        )

    if file is not None:
        bill_bytes = await file.read(MAX_BILL_BYTES + 1)
        if len(bill_bytes) > MAX_BILL_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="Bill exceeds the 15 MB size limit."
            )
    elif bill_url and bill_url.strip():
        bill_bytes = _fetch_bill_bytes_from_url(bill_url)
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Provide either an uploaded 'file' or a Cloudinary 'bill_url'."
        )

    if not bill_bytes:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Bill file is empty."
        )

    try:
        extracted_text, is_digital_pdf = extract_bill_text_with_meta(bill_bytes)
    except ValueError as exc:
        ai_logger.error("OCR_EXTRACT_FAIL", f"Non-extractable bill file: {exc}")
        return {
            "success": True,
            "correctness_score": 0,
            "raw_score": 0,
            "penalty_points": 0,
            "ai_confidence": 0.0,
            "confidence_level": "UNREADABLE",
            "summary": "This image/file is not in an extractable format. Please upload a clear PDF (max 2 MB).",
            "has_warnings": True,
            "checks": [
                {
                    "key": "readability",
                    "label": "Text Readability",
                    "points": 0,
                    "max_points": 10,
                    "status": "FAIL",
                    "detail": "Image/file is not in an extractable format.",
                }
            ],
            "penalties": [],
            "duplicate_check": {
                "potential_duplicate": False,
                "match_percentage": 0.0,
                "shared_bill_id": None,
                "matched_expense_id": None,
                "reason": "File not extractable.",
            },
            "amount_check": None,
            "invoice_details": {
                "vendorName": "",
                "invoiceNumber": "",
                "invoiceDate": None,
                "items": [],
                "subtotal": 0.0,
                "gst": 0.0,
                "totalAmount": 0.0,
                "currency": "INR",
            },
            "gstin": None,
            "phone": None,
            "source_type": "unreadable",
            "ocr_time_seconds": round(time.perf_counter() - t_start, 2),
            "extracted_text": "",
        }

    if len(extracted_text.strip()) < 25:
        return {
            "success": True,
            "correctness_score": 0,
            "raw_score": 0,
            "penalty_points": 0,
            "ai_confidence": 0.0,
            "confidence_level": "UNREADABLE",
            "summary": "This image/file is not in an extractable format. Please upload a clear PDF (max 2 MB).",
            "has_warnings": True,
            "checks": [
                {
                    "key": "readability",
                    "label": "Text Readability",
                    "points": 0,
                    "max_points": 10,
                    "status": "FAIL",
                    "detail": "Image/file is not in an extractable format.",
                }
            ],
            "penalties": [],
            "duplicate_check": {
                "potential_duplicate": False,
                "match_percentage": 0.0,
                "shared_bill_id": None,
                "matched_expense_id": None,
                "reason": "File not extractable.",
            },
            "amount_check": None,
            "invoice_details": {
                "vendorName": "",
                "invoiceNumber": "",
                "invoiceDate": None,
                "items": [],
                "subtotal": 0.0,
                "gst": 0.0,
                "totalAmount": 0.0,
                "currency": "INR",
            },
            "gstin": None,
            "phone": None,
            "source_type": "digital_pdf" if is_digital_pdf else "image_or_scanned_ocr",
            "ocr_time_seconds": round(time.perf_counter() - t_start, 2),
            "extracted_text": extracted_text,
        }

    score_result = score_bill_correctness(
        bill_bytes,
        extracted_text,
        is_digital_pdf=is_digital_pdf,
    )
    fields = score_result["extracted_fields"]
    invoice_details = build_expense_invoice_details(fields)

    # Compare against prior expenses for the same event in MongoDB (no temp JSON file)
    duplicate_check: Dict[str, Any] = {
        "potential_duplicate": False,
        "match_percentage": 0.0,
        "shared_bill_id": None,
        "matched_expense_id": None,
        "reason": "No previous bills to compare against.",
    }
    if event_id and ObjectId.is_valid(event_id):
        try:
            db = get_db()
            query_filter: Dict[str, Any] = {
                "eventId": ObjectId(event_id),
                "isDeleted": {"$ne": True},
                "billAnalysis.extractedText": {"$exists": True, "$ne": ""},
            }
            if expense_id and ObjectId.is_valid(expense_id):
                query_filter["_id"] = {"$ne": ObjectId(expense_id)}
            prior_docs = list(
                db.expenses.find(
                    query_filter,
                    {"_id": 1, "billAnalysis.extractedText": 1},
                ).limit(200)
            )
            best_sim: Optional[Dict[str, Any]] = None
            best_doc_id: Optional[str] = None
            for doc in prior_docs:
                ref_text = (doc.get("billAnalysis") or {}).get("extractedText") or ""
                if not ref_text:
                    continue
                sim = compare_bill_similarity(extracted_text, ref_text)
                if best_sim is None or sim["match_percentage"] > best_sim["match_percentage"]:
                    best_sim = sim
                    best_doc_id = str(doc["_id"])
            if best_sim is not None:
                duplicate_check["match_percentage"] = best_sim["match_percentage"]
                duplicate_check["shared_bill_id"] = best_sim["shared_bill_id"]
                duplicate_check["reason"] = best_sim["reason"]
                if best_sim["is_duplicate"]:
                    duplicate_check["potential_duplicate"] = True
                    duplicate_check["matched_expense_id"] = best_doc_id
        except Exception as exc:
            ai_logger.error("OCR_DUP_CHECK_WARNING", f"MongoDB duplicate check skipped: {exc}")

    checks = list(score_result["checks"])
    penalties = list(score_result["penalties"])
    correctness_score = int(score_result["correctness_score"])
    penalty_points = int(score_result["penalty_points"])
    confidence_level = score_result["confidence_level"]
    summary = score_result["summary"]
    has_warnings = bool(score_result["has_warnings"])

    amount_check: Optional[Dict[str, Any]] = None
    if requested_amount is not None and fields["amount"] is not None:
        req_amt = round(float(requested_amount), 2)
        ext_amt = round(float(fields["amount"]), 2)
        discrepancy = round(abs(req_amt - ext_amt), 2)
        exact_match = discrepancy <= 0.01
        amount_check = {
            "requested_amount": req_amt,
            "extracted_amount": ext_amt,
            "discrepancy": discrepancy,
            "matches": exact_match,
        }
        if not exact_match:
            checks.append({
                "key": "claimed_amount",
                "label": "Claimed Amount Match",
                "points": 0,
                "max_points": 15,
                "status": "FAIL",
                "detail": f"Claimed Rs. {req_amt:g} does not exactly match bill total Rs. {ext_amt:g} (difference: Rs. {discrepancy:g}).",
            })
            penalties.append({"label": "Claimed amount does not match bill total", "points": -30})
            penalty_points -= 30
            correctness_score = min(45, max(0, correctness_score - 30))
            confidence_level = "LOW"
            has_warnings = True
            summary = f"Claimed amount (Rs. {req_amt:g}) does not match bill total (Rs. {ext_amt:g}) — flagged red."
        else:
            checks.append({
                "key": "claimed_amount",
                "label": "Claimed Amount Match",
                "points": 15,
                "max_points": 15,
                "status": "PASS",
                "detail": f"Claimed Rs. {req_amt:g} exactly matches bill total Rs. {ext_amt:g}.",
            })

    return {
        "success": True,
        "correctness_score": correctness_score,
        "raw_score": score_result["raw_score"],
        "penalty_points": penalty_points,
        "ai_confidence": round(correctness_score / 100.0, 2),
        "confidence_level": confidence_level,
        "summary": summary,
        "has_warnings": has_warnings,
        "checks": checks,
        "penalties": penalties,
        "duplicate_check": duplicate_check,
        "amount_check": amount_check,
        "invoice_details": invoice_details,
        "gstin": fields["gstin"],
        "phone": fields["phone"],
        "source_type": fields["source_type"],
        "ocr_time_seconds": round(time.perf_counter() - t_start, 2),
        "extracted_text": extracted_text,
    }


app.include_router(api_router)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(
        "main:app",
        host=os.getenv("PYTHON_AI_HOST", "127.0.0.1"),
        port=int(os.getenv("PYTHON_AI_PORT", "8001")),
        reload=False
    )
