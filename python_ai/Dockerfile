# EventHub Python AI Microservice (FastAPI + LangChain + Qdrant + HuggingFace)
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HOME=/app/.cache/huggingface

# System dependencies for PyPDF / scientific wheels and healthchecks
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Run as non-root UID 1000 (required by Hugging Face Spaces & good container security)
RUN useradd -m -u 1000 appuser && \
    mkdir -p /app/logs /app/python_ai/logs /app/.cache/huggingface && \
    chown -R appuser:appuser /app

WORKDIR /app/python_ai

# Install CPU-only PyTorch first to avoid ~2GB of CUDA packages
RUN pip install --no-cache-dir --upgrade pip && \
    pip install --no-cache-dir torch --index-url https://download.pytorch.org/whl/cpu

# Install Python dependencies with Docker layer caching
COPY --chown=appuser:appuser requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy service source code
COPY --chown=appuser:appuser . .

# Optional: set PRELOAD_MODELS=true at build time to bake HuggingFace models into the image
ARG PRELOAD_MODELS=false
RUN if [ "$PRELOAD_MODELS" = "true" ]; then \
        python -c "from sentence_transformers import SentenceTransformer, CrossEncoder; SentenceTransformer('BAAI/bge-small-en-v1.5'); CrossEncoder('BAAI/bge-reranker-base')"; \
    fi

USER appuser

# Local default port 8001; Render injects $PORT (10000), Hugging Face Spaces uses 7860
EXPOSE 8001

# Keep 1 worker so HuggingFace models aren't duplicated in RAM and MemorySaver keeps thread state
CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT:-8001} --workers 1"]
