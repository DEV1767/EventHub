"""Deploy EventHub python_ai to a Hugging Face Gradio Space.

Usage:
  1. Login once (or set HF_TOKEN env var with a Write token):
       .\\venv\\Scripts\\hf.exe auth login
  2. Dry-run to inspect files that will be uploaded:
       .\\venv\\Scripts\\python.exe deploy_hf.py --repo-id <hf-username>/eventhub-ai --dry-run
  3. Upload code + sync secrets (auto-detects your HF username if --repo-id is omitted):
       .\\venv\\Scripts\\python.exe deploy_hf.py --sync-secrets
"""

import argparse
import os
from pathlib import Path
from dotenv import dotenv_values
from huggingface_hub import HfApi
from huggingface_hub.errors import HfHubHTTPError

BASE_DIR = Path(__file__).resolve().parent

ALLOW_PATTERNS = [
    "app.py",
    "main.py",
    "bill_correctness.py",
    "requirements.txt",
    "guardrails.py",
    "prompts.py",
    "ai_logger.py",
    "groq_keys.py",
    "langsmith_config.py",
    "Rag_services/*.py",
    "agent_services/*.py",
]

IGNORE_PATTERNS = [
    "venv/*",
    ".venv/*",
    "__pycache__/*",
    "*/__pycache__/*",
    "*.pyc",
    "logs/*",
    "*.log",
    ".env",
    ".env.*",
    "Dockerfile",
    ".dockerignore",
    "deploy_hf.py",
]

SECRET_KEYS = [
    "INTERNAL_API_KEY",
    "MONGO_URL",
    "REDIS_URL",
    "GROQ_API_KEY",
    "QDRANT_URL",
    "QDRANT_API_KEY",
    "ALLOWED_BACKEND_ORIGIN",
    "LANGSMITH_TRACING",
    "LANGSMITH_API_KEY",
    "LANGSMITH_PROJECT",
    "LANGSMITH_ENDPOINT",
    "LANGSMITH_AGENT_ID",
    "LANGSMITH_AGENT_ENVIRONMENT",
]


def collect_upload_files() -> list[str]:
    """Return sorted relative file paths matching ALLOW_PATTERNS."""
    matched: set[str] = set()
    for pattern in ALLOW_PATTERNS:
        for file_path in BASE_DIR.glob(pattern):
            if file_path.is_file():
                rel = file_path.relative_to(BASE_DIR).as_posix()
                if "__pycache__" not in rel:
                    matched.add(rel)
    return sorted(matched)


def load_env_candidates(env_file: str | None) -> dict[str, str]:
    """Load non-empty key/value pairs from explicit env file, local .env, or parent .env."""
    candidates = []
    if env_file:
        candidates.append(Path(env_file))
    else:
        candidates.extend([BASE_DIR.parent / ".env", BASE_DIR / ".env"])

    merged: dict[str, str] = {}
    for candidate in candidates:
        if candidate.is_file():
            for k, v in dotenv_values(candidate).items():
                if v:
                    merged[k] = v
    return merged


def space_url_from_repo_id(repo_id: str) -> str:
    owner, name = repo_id.split("/", 1)
    slug = f"{owner}-{name}".lower().replace("_", "-").replace(".", "-")
    return f"https://{slug}.hf.space"


def resolve_repo_id(api: HfApi | None, repo_id: str | None, space_name: str, dry_run: bool) -> str:
    """Resolve <username>/<space_name>, auto-detecting the logged-in HF user when omitted."""
    if repo_id:
        if "YOUR_HF_USERNAME" in repo_id or "YOUR_SPACE_NAME" in repo_id:
            raise SystemExit(
                "Replace YOUR_HF_USERNAME/YOUR_SPACE_NAME with your real Hugging Face username and Space name, "
                "or omit --repo-id to auto-detect your logged-in Hugging Face username."
            )
        if "/" in repo_id:
            return repo_id
        space_name = repo_id

    if dry_run:
        return f"<logged-in-hf-user>/{space_name}"

    assert api is not None
    try:
        username = api.whoami().get("name")
    except Exception as exc:
        raise SystemExit(
            f"Not logged in to Hugging Face ({exc}). Run .\\venv\\Scripts\\hf.exe auth login first."
        ) from exc
    if not username:
        raise SystemExit("Could not resolve Hugging Face username from active token.")
    return f"{username}/{space_name}"


def main() -> None:
    parser = argparse.ArgumentParser(description="Upload python_ai to a Hugging Face Gradio Space.")
    parser.add_argument("--repo-id", default=None, help="Optional Space repo id, e.g. username/EVENTHUB_RAG")
    parser.add_argument("--space-name", default="EVENTHUB_RAG", help="Space name when --repo-id is omitted (default: EVENTHUB_RAG)")
    parser.add_argument("--private", action="store_true", help="Create Space as private if it does not exist")
    parser.add_argument("--sync-secrets", action="store_true", help="Sync required API keys from .env to Space Secrets")
    parser.add_argument("--env-file", default=None, help="Optional path to .env file for --sync-secrets")
    parser.add_argument("--dry-run", action="store_true", help="List files and target Space URL without uploading")
    args = parser.parse_args()

    token = os.getenv("HF_TOKEN") or None
    api = None if args.dry_run else HfApi(token=token)
    repo_id = resolve_repo_id(api, args.repo_id, args.space_name, args.dry_run)

    files = collect_upload_files()
    target_url = space_url_from_repo_id(repo_id)

    print(f"Target Space : https://huggingface.co/spaces/{repo_id}")
    print(f"Backend URL  : {target_url}")
    print(f"Files ({len(files)}):")
    for rel in files:
        print(f"  - {rel}")

    if args.dry_run:
        if args.sync_secrets:
            env_map = load_env_candidates(args.env_file)
            present = [k for k in SECRET_KEYS if env_map.get(k) or os.getenv(k)]
            print(f"Secrets ready ({len(present)}): {', '.join(present) if present else 'none found'}")
        print("\nDry run complete. Remove --dry-run to upload.")
        return

    assert api is not None
    if api.repo_exists(repo_id=repo_id, repo_type="space"):
        print("\nFound existing Hugging Face Space; skipping create_repo...")
    else:
        print("\nEnsuring Gradio Space exists...")
        try:
            api.create_repo(
                repo_id=repo_id,
                repo_type="space",
                space_sdk="gradio",
                private=args.private,
                exist_ok=True,
            )
        except HfHubHTTPError as exc:
            if exc.response is not None and exc.response.status_code == 403:
                raise SystemExit(
                    f"403 Forbidden creating/updating '{repo_id}'. Make sure your HF token is a 'Write' token "
                    "(or a Fine-grained token with Write access to repositories/Spaces under your account)."
                ) from exc
            raise

    if args.sync_secrets:
        env_map = load_env_candidates(args.env_file)
        try:
            existing_vars = set((api.get_space_variables(repo_id) or {}).keys())
        except Exception:
            existing_vars = set()
        synced = []
        removed_vars = []
        for key in SECRET_KEYS:
            val = env_map.get(key) or os.getenv(key)
            if val:
                if key in existing_vars:
                    api.delete_space_variable(repo_id=repo_id, key=key)
                    removed_vars.append(key)
                api.add_space_secret(repo_id=repo_id, key=key, value=val)
                synced.append(key)
        if removed_vars:
            print(f"Removed {len(removed_vars)} colliding variable(s): {', '.join(removed_vars)}")
        print(f"Synced {len(synced)} secret(s): {', '.join(synced)}")

    print("\nUploading python_ai application files...")
    api.upload_folder(
        repo_id=repo_id,
        repo_type="space",
        folder_path=str(BASE_DIR),
        allow_patterns=ALLOW_PATTERNS,
        ignore_patterns=IGNORE_PATTERNS,
        commit_message="Deploy EventHub Python AI Gradio + FastAPI service",
    )

    print("\nUpload complete!")
    print(f"Set PYTHON_AI_URL={target_url} on your Render Node backend.")


if __name__ == "__main__":
    main()
