import os
import sys
from typing import List
from dotenv import load_dotenv
from langchain_core.documents import Document
from langchain_huggingface import HuggingFaceEmbeddings
from langchain_qdrant import QdrantVectorStore
from qdrant_client import QdrantClient, models
from qdrant_client.http.models import Distance, VectorParams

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
        def qdrant(*args, **kwargs): pass
        @staticmethod
        def success(tag, msg): print(f"[SUCCESS] [{tag}] {msg}")
        @staticmethod
        def error(tag, msg, **kwargs): print(f"[ERROR] [{tag}] {msg}")
    ai_logger = DummyLogger

load_dotenv()


class QdrantVectorService:
    
    def __init__(self, collection_name: str = "eventhub_knowledge"):
        self.collection_name = collection_name
        self.qdrant_url = os.getenv("QDRANT_URL")
        self.qdrant_api_key = os.getenv("QDRANT_API_KEY")

        if not self.qdrant_url or not self.qdrant_api_key:
            raise ValueError("QDRANT_URL and QDRANT_API_KEY must be set in your .env")

        self.client = QdrantClient(
            url=self.qdrant_url,
            api_key=self.qdrant_api_key
        )

        self.embeddings = HuggingFaceEmbeddings(
            model_name="BAAI/bge-small-en-v1.5",
            model_kwargs={"device": "cpu"},
            encode_kwargs={"normalize_embeddings": True}
        )

        self.vector_dim = 384
        self._ensure_collection_exists()

        self.vector_store = QdrantVectorStore(
            client=self.client,
            collection_name=self.collection_name,
            embedding=self.embeddings
        )

    def _ensure_collection_exists(self):
        collections = [c.name for c in self.client.get_collections().collections]
        if self.collection_name not in collections:
            self.client.create_collection(
                collection_name=self.collection_name,
                vectors_config=VectorParams(size=self.vector_dim, distance=Distance.COSINE)
            )

    def upsert_documents(self, documents: List[Document]) -> List[str]:
        if not documents:
            ai_logger.info("QDRANT", "No document chunks provided for upsert.")
            return []

        ai_logger.info("EMBEDDING", f"Generating {self.vector_dim}-dim dense embeddings via HuggingFace for {len(documents)} chunk(s)...")
        ai_logger.info("QDRANT_UPLOAD", f"Connecting and uploading {len(documents)} vector points to Qdrant Cloud collection '{self.collection_name}'...")

        try:
            ids = self.vector_store.add_documents(documents)
            ai_logger.qdrant("UPSERT_SUCCESS", self.collection_name, len(documents), self.vector_dim)
            ai_logger.success("QDRANT_COMPLETED", f"Successfully indexed {len(documents)} chunk(s) in Qdrant Cloud. IDs: {ids[:3]}...")
            return ids
        except Exception as e:
            ai_logger.error("QDRANT_UPSERT_FAILED", f"Failed to upsert points into collection '{self.collection_name}'", e)
            raise e

    def search_event_chunks(self, query: str, event_id: str, top_k: int = 4) -> List[Document]:
        event_filter = models.Filter(
            must=[
                models.FieldCondition(
                    key="metadata.event_id",
                    match=models.MatchValue(value=str(event_id))
                )
            ]
        )

        return self.vector_store.similarity_search(
            query=query,
            k=top_k,
            filter=event_filter
        )
