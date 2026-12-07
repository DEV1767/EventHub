import os
import sys
import logging
import tempfile
from datetime import datetime

# Root logs directory (fall back to temp dir if parent directory is read-only)
ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOG_DIR = os.path.join(ROOT_DIR, "logs")
LOCAL_LOG_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "logs")
FALLBACK_LOG_DIR = os.path.join(tempfile.gettempdir(), "eventhub_logs")

for _dir_name in ("LOG_DIR", "LOCAL_LOG_DIR"):
    _candidate = globals()[_dir_name]
    try:
        os.makedirs(_candidate, exist_ok=True)
    except OSError:
        os.makedirs(FALLBACK_LOG_DIR, exist_ok=True)
        globals()[_dir_name] = FALLBACK_LOG_DIR

SHARED_LOG_FILE = os.path.join(LOG_DIR, "ai_operations.log")
MICROSERVICE_LOG_FILE = os.path.join(LOCAL_LOG_DIR, "ai_microservice.log")


class Colors:
    CYAN = "\033[96m"
    GREEN = "\033[92m"
    YELLOW = "\033[93m"
    MAGENTA = "\033[95m"
    BLUE = "\033[94m"
    RED = "\033[91m"
    GRAY = "\033[90m"
    BOLD = "\033[1m"
    RESET = "\033[0m"


def _write_to_files(message: str):
    timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    clean_msg = f"[{timestamp}] {message}\n"
    for path in [SHARED_LOG_FILE, MICROSERVICE_LOG_FILE]:
        try:
            with open(path, "a", encoding="utf-8") as f:
                f.write(clean_msg)
        except Exception:
            pass


class AITerminalLogger:
    @staticmethod
    def header(title: str):
        border = "=" * 70
        print(f"\n{Colors.MAGENTA}{Colors.BOLD}{border}{Colors.RESET}")
        print(f"{Colors.MAGENTA}{Colors.BOLD}   🚀 [AI PIPELINE] {title.upper()}{Colors.RESET}")
        print(f"{Colors.MAGENTA}{Colors.BOLD}{border}{Colors.RESET}")
        _write_to_files(f"[STAGE] === {title.upper()} ===")

    @staticmethod
    def section(name: str):
        print(f"{Colors.CYAN}{Colors.BOLD}▶ [{name.upper()}]{Colors.RESET}")
        _write_to_files(f"[SECTION] {name.upper()}")

    @staticmethod
    def info(tag: str, message: str):
        timestamp = datetime.now().strftime("%H:%M:%S")
        print(f"{Colors.GRAY}[{timestamp}]{Colors.RESET} {Colors.GREEN}[INFO]{Colors.RESET} {Colors.YELLOW}[{tag}]{Colors.RESET} {message}")
        sys.stdout.flush()
        _write_to_files(f"[INFO] [{tag}] {message}")

    @staticmethod
    def chunk(chunk_idx: int, total_chunks: int, char_count: int, preview: str, doc_type: str = "pdf"):
        timestamp = datetime.now().strftime("%H:%M:%S")
        preview_clean = preview.replace("\n", " ").strip()[:140]
        print(f"{Colors.GRAY}[{timestamp}]{Colors.RESET} {Colors.BLUE}[CHUNK {chunk_idx}/{total_chunks}]{Colors.RESET} ({char_count} chars, type={doc_type}): {Colors.GRAY}\"{preview_clean}...\"{Colors.RESET}")
        sys.stdout.flush()
        _write_to_files(f"[CHUNK {chunk_idx}/{total_chunks}] ({char_count} chars): \"{preview_clean}...\"")

    @staticmethod
    def qdrant(action: str, collection: str, point_count: int, vector_dim: int = 384):
        timestamp = datetime.now().strftime("%H:%M:%S")
        msg = f"Qdrant {action} | Collection: '{collection}' | Points: {point_count} | Dim: {vector_dim}d"
        print(f"{Colors.GRAY}[{timestamp}]{Colors.RESET} {Colors.MAGENTA}{Colors.BOLD}[QDRANT VECTOR STORE]{Colors.RESET} {Colors.GREEN}{msg}{Colors.RESET}")
        sys.stdout.flush()
        _write_to_files(f"[QDRANT] {msg}")

    @staticmethod
    def mongo(collection: str, doc_id: str, status: str = "indexed"):
        timestamp = datetime.now().strftime("%H:%M:%S")
        msg = f"MongoDB Synced | Collection: '{collection}' | Record ID: {doc_id} | Status: {status}"
        print(f"{Colors.GRAY}[{timestamp}]{Colors.RESET} {Colors.CYAN}{Colors.BOLD}[MONGODB ATLAS]{Colors.RESET} {msg}")
        sys.stdout.flush()
        _write_to_files(f"[MONGODB] {msg}")

    @staticmethod
    def rag_query(event_id: str, query: str, retrieved_chunks_count: int, top_sources: list = None):
        AITerminalLogger.header("Incoming Student RAG Query")
        AITerminalLogger.info("QUERY", f"Event ID: {event_id} | Query: \"{query}\"")
        AITerminalLogger.info("HYBRID_SEARCH", f"Retrieved {retrieved_chunks_count} relevant context chunks from Qdrant + BM25")
        if top_sources:
            for idx, src in enumerate(top_sources[:3], 1):
                clean_src = src.replace("\n", " ").strip()[:110]
                print(f"   {Colors.YELLOW}↳ Match #{idx}:{Colors.RESET} {clean_src}...")
                _write_to_files(f"[RAG_MATCH #{idx}] {clean_src}...")

    @staticmethod
    def success(tag: str, message: str):
        timestamp = datetime.now().strftime("%H:%M:%S")
        print(f"{Colors.GRAY}[{timestamp}]{Colors.RESET} {Colors.GREEN}{Colors.BOLD}✔ [{tag}] {message}{Colors.RESET}")
        sys.stdout.flush()
        _write_to_files(f"[SUCCESS] [{tag}] {message}")

    @staticmethod
    def error(tag: str, message: str, exception: Exception = None):
        timestamp = datetime.now().strftime("%H:%M:%S")
        err_detail = f" - Error: {str(exception)}" if exception else ""
        print(f"{Colors.GRAY}[{timestamp}]{Colors.RESET} {Colors.RED}{Colors.BOLD}✖ [{tag}] {message}{err_detail}{Colors.RESET}")
        sys.stdout.flush()
        _write_to_files(f"[ERROR] [{tag}] {message}{err_detail}")


ai_logger = AITerminalLogger
