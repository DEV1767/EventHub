import os
import sys
from datetime import datetime, timezone, timedelta
from typing import List, Any, Dict
from langchain_core.documents import Document
from langchain_text_splitters import RecursiveCharacterTextSplitter
from langchain_community.document_loaders import PyPDFLoader

# Ensure parent directory is in path for ai_logger
parent_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if parent_dir not in sys.path:
    sys.path.insert(0, parent_dir)

try:
    from ai_logger import ai_logger
except ImportError:
    class DummyLogger:
        @staticmethod
        def header(*args, **kwargs): pass
        @staticmethod
        def info(tag, msg): print(f"[{tag}] {msg}")
        @staticmethod
        def chunk(*args, **kwargs): pass
        @staticmethod
        def success(tag, msg): print(f"[SUCCESS] [{tag}] {msg}")
        @staticmethod
        def error(tag, msg, **kwargs): print(f"[ERROR] [{tag}] {msg}")
    ai_logger = DummyLogger


class EventDocumentLoader:
    IST_OFFSET = timezone(timedelta(hours=5, minutes=30))

    @classmethod
    def _format_ist(cls, value: Any, fallback: str = "TBD") -> str:
        if not value:
            return fallback
        try:
            if isinstance(value, datetime):
                dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
            else:
                raw = str(value).strip().replace("Z", "+00:00")
                dt = datetime.fromisoformat(raw)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
            ist_dt = dt.astimezone(cls.IST_OFFSET)
            return ist_dt.strftime("%a, %d %b %Y, %I:%M %p IST")
        except Exception:
            return str(value)

    def __init__(self, chunk_size: int = 600, chunk_overlap: int = 80):
        self.chunk_size = chunk_size
        self.chunk_overlap = chunk_overlap
        self.splitter = RecursiveCharacterTextSplitter(
            chunk_size=self.chunk_size,
            chunk_overlap=self.chunk_overlap,
            separators=["\n\n", "\n", "• ", "- ", ". ", " ", ""]
        )

    def load_from_dict(self, event: Dict[str, Any]) -> List[Document]:
        event_id = str(event.get("_id") or event.get("id", ""))
        title = event.get("title", "Untitled Event")
        base_metadata = {
            "event_id": event_id,
            "event_title": title,
            "collegename": event.get("collegename") or event.get("college_name", "")
        }

        raw_docs: List[Document] = []
        team_size = event.get("teamSize") or {}
        team_info = (
            f"Individual ({team_size.get('min', 1)})"
            if team_size.get("max", 1) == 1
            else f"Team of {team_size.get('min', 1)} to {team_size.get('max', 1)} members"
        )

        event_content = (
            f"Event: {title}\n"
            f"Category: {event.get('category', 'N/A')}\n"
            f"Department: {event.get('department', 'N/A')}\n"
            f"Description: {event.get('description', '')}\n"
            f"Venue: {event.get('venue', 'TBD')}\n"
            f"Participation: {event.get('participationType', 'Individual')} ({team_info})\n"
            f"Registration Fee: Rs. {event.get('registrationFee', 0)}\n"
            f"Timeline: {self._format_ist(event.get('startDate'), 'TBD')} to {self._format_ist(event.get('endDate'), 'TBD')}"
        )
        raw_docs.append(Document(page_content=event_content, metadata={**base_metadata, "doc_type": "overview"}))

        eligibility_info = (
            f"Event: {title}\n"
            f"Eligibility: {event.get('eligibility', 'Open to all students')}\n"
            f"Registration Instructions: {event.get('registrationInstructions', 'N/A')}\n"
            f"Registration Window: {self._format_ist(event.get('registrationStartDate'), 'N/A')} to {self._format_ist(event.get('registrationEndDate'), 'N/A')}"
        )
        raw_docs.append(Document(page_content=eligibility_info, metadata={**base_metadata, "doc_type": "eligibility"}))

        rules = event.get("rules", [])
        if rules:
            formatted_rules = "\n".join([f"{i+1}. {rule}" for i, rule in enumerate(rules)])
            rules_content = (
                f"Rules and Regulations for {title}:\n"
                f"{formatted_rules}\n"
                f"Terms: {event.get('termsAndConditions') or event.get('termAndCondition', 'Standard campus regulations apply.')}"
            )
            raw_docs.append(Document(page_content=rules_content, metadata={**base_metadata, "doc_type": "rules"}))

        cert = event.get("certificate", {})
        cert_info = f"Certificate Provided: {'Yes' if cert.get('isProvided', True) else 'No'} (Type: {cert.get('type', 'Participation')})"

        contact_content = (
            f"Event: {title}\n"
            f"{cert_info}\n"
            f"Contact Email: {event.get('contactEmail', 'N/A')}\n"
            f"Contact Phone: {event.get('contactPhone', 'N/A')}"
        )
        raw_docs.append(Document(page_content=contact_content, metadata={**base_metadata, "doc_type": "contact_and_certs"}))

        return self.splitter.split_documents(raw_docs)

    def load_from_pdf(self, file_path: str, event_id: str, title: str = "", college_name: str = "") -> List[Document]:
        if not os.path.exists(file_path):
            raise FileNotFoundError(f"PDF file does not exist: {file_path}")

        file_size_kb = os.path.getsize(file_path) / 1024
        file_name = os.path.basename(file_path)

        ai_logger.header(f"PDF Chunking Pipeline: '{file_name}'")
        ai_logger.info("PDF_LOADER", f"Reading document '{file_name}' ({file_size_kb:.1f} KB) for Event ID: {event_id}")

        loader = PyPDFLoader(file_path)
        pages = loader.load()

        ai_logger.info("PAGE_EXTRACTION", f"Successfully parsed {len(pages)} page(s) from PDF.")

        for page in pages:
            page.metadata.update({
                "event_id": str(event_id),
                "event_title": title,
                "college_name": college_name,
                "doc_type": "pdf_guideline",
                "source_file": file_name
            })

        ai_logger.info("SPLITTER", f"Splitting text using RecursiveCharacterTextSplitter (chunk_size={self.chunk_size}, overlap={self.chunk_overlap})...")
        chunks = self.splitter.split_documents(pages)

        ai_logger.success("CHUNKING_COMPLETE", f"Generated {len(chunks)} text chunk(s) from {len(pages)} page(s).")

        for idx, c in enumerate(chunks, 1):
            ai_logger.chunk(idx, len(chunks), len(c.page_content), c.page_content, doc_type="pdf_guideline")

        return chunks

    def load_from_text(self, text: str, event_id: str, title: str = "", doc_type: str = "custom") -> List[Document]:
        chunks = self.splitter.split_text(text)
        return [
            Document(
                page_content=chunk,
                metadata={"event_id": str(event_id), "event_title": title, "doc_type": doc_type}
            )
            for chunk in chunks
        ]
