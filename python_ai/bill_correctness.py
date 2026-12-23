"""EventHub Bill Correctness OCR & Scoring Engine (RapidOCR + optional EasyOCR + PyMuPDF + RapidFuzz)."""

from __future__ import annotations

import io
import re
import threading
from typing import Any

import cv2
try:
    import easyocr
except ImportError:
    easyocr = None
import numpy as np
from PIL import Image
from rapidfuzz import fuzz

try:
    from rapidocr_onnxruntime import RapidOCR
except ImportError:
    RapidOCR = None

try:
    import pymupdf
except ImportError:
    pymupdf = None


_GSTIN_RE = re.compile(r"\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b")
_LABELED_GSTIN_RE = re.compile(r"\bGSTIN\b[^A-Z0-9\n|]{0,6}([A-Z0-9]{6,22})\b", re.IGNORECASE)
_VALID_PAN_ENTITY_TYPES = set("PCHFATBLJG")
_CITY_TO_STATE_CODE = {
    "KARNATAKA": "29",
    "BENGALURU": "29",
    "BANGALORE": "29",
    "SHIVAMOGGA": "29",
    "SHIVAMGGGA": "29",
    "SHIMOGA": "29",
    "MYSURU": "29",
    "MAHARASHTRA": "27",
    "MUMBAI": "27",
    "PUNE": "27",
    "NAGPUR": "27",
    "DELHI": "07",
    "NEW DELHI": "07",
    "TELANGANA": "36",
    "HYDERABAD": "36",
    "TAMIL NADU": "33",
    "CHENNAI": "33",
    "COIMBATORE": "33",
    "WEST BENGAL": "19",
    "KOLKATA": "19",
    "GUJARAT": "24",
    "AHMEDABAD": "24",
    "SURAT": "24",
    "UTTAR PRADESH": "09",
    "NOIDA": "09",
    "LUCKNOW": "09",
    "HARYANA": "06",
    "GURUGRAM": "06",
    "RAJASTHAN": "08",
    "JAIPUR": "08",
    "KERALA": "32",
    "KOCHI": "32",
}
_CGST_AMT_RE = re.compile(
    r"\bCGST\b(?:[^0-9\n|]{0,6}\(?\s*\d{1,2}(?:\.\d{1,2})?\s*%\s*\)?)?[^0-9\n|]{0,12}([0-9][0-9,]*(?:\.[0-9]{1,2})?)(?=\s*(?:\||$))",
    re.IGNORECASE,
)
_SGST_AMT_RE = re.compile(
    r"\bSGST\b(?:[^0-9\n|]{0,6}\(?\s*\d{1,2}(?:\.\d{1,2})?\s*%\s*\)?)?[^0-9\n|]{0,12}([0-9][0-9,]*(?:\.[0-9]{1,2})?)(?=\s*(?:\||$))",
    re.IGNORECASE,
)
_IGST_AMT_RE = re.compile(
    r"\bIGST\b(?:[^0-9\n|]{0,6}\(?\s*\d{1,2}(?:\.\d{1,2})?\s*%\s*\)?)?[^0-9\n|]{0,12}([0-9][0-9,]*(?:\.[0-9]{1,2})?)(?=\s*(?:\||$))",
    re.IGNORECASE,
)
_LINE_QTY_RATE_AMT_RE = re.compile(
    r"\s(\d{1,4})\s+([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s+([0-9][0-9,]*(?:\.[0-9]{1,2})?)$"
)
_LINE_TRAILING_AMT_RE = re.compile(
    r"(?:\s|X\s*\d+\s*)([0-9][0-9,]*(?:\.[0-9]{1,2})?)$",
    re.IGNORECASE,
)
_DATE_RE = re.compile(r"\b(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b")
_DATE_LABELED_RE = re.compile(
    r"\bDATE\b[^0-9A-Za-z\n|]{0,6}([0-9OIl]{1,2}[./-][0-9OIl]{1,2}[./-][0-9OIl]{1,4})",
    re.IGNORECASE,
)
_ID_LABELED_RE = re.compile(
    r"\b(?:INV(?:OICE)?|BILL|RCPT|RECEIPT|REF|VOUCHER|CASH\s*MEMO|SLIP|NO\.?|#)\s*[:#-]?\s*([A-Z0-9][A-Z0-9/_-]{1,20})\b",
    re.IGNORECASE,
)
_ID_TOKEN_RE = re.compile(r"\b[A-Z]{1,5}[-/]\d{2,10}(?:[-/][A-Z0-9]{1,6})?\b")
_ZERO_TOTAL_RE = re.compile(
    r"(?:\bI?GRAND\s*TOTAL|\bNET\s*(?:TOTAL|AMOUNT|PAYABLE)|\bTOTAL\s*AMOUNT|\bAMOUNT\s*PAYABLE|\bTOTAL|\bAMOUNT|\bPAYABLE)\b"
    r"[^0-9A-Za-z\n|]{0,14}(?:RS\.?|INR|₹)?\s*(?<![0-9A-Z])(?:[0O]+(?:\.[0O]{1,2})?|\.+[0O]{2})(?![0-9A-Z.])",
    re.IGNORECASE,
)
_TOTAL_AMOUNT_RE = re.compile(
    r"(?:\bI?GRAND\s*TOTAL|\bNET\s*(?:TOTAL|AMOUNT|PAYABLE)|\bTOTAL\s*AMOUNT|\bAMOUNT\s*PAYABLE|\bTOTAL|\bAMOUNT|\bPAYABLE)\b"
    r"[^0-9A-Za-z\n|]{0,14}(?:RS\.?|INR|₹)?\s*([0-9][0-9,O]*(?:\.[0-9O]{1,2})?)(?![A-Z])",
    re.IGNORECASE,
)
_PHONE_RE = re.compile(
    r"\b(?:MOB(?:ILE)?|PH(?:ONE)?|TEL|CELL)\b[^0-9A-Za-z\n]{0,10}[0-9][0-9\s-]{6,15}",
    re.IGNORECASE,
)
_ANY_PHONE_RE = re.compile(r"(?<!\d)(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?!\d)")
_STANDALONE_BILL_NO_RE = re.compile(r"(?:^|\|\s*)(\d{3,6})(?=\s*(?:\||$))")
_NUMBER_RE = re.compile(r"(?<![A-Z0-9.])([0-9][0-9,]*(?:\.[0-9]{1,2})?)(?![A-Z0-9.])")
_DUMMY_PAN_RE = re.compile(
    r"\b\d{2}(?:ABCDE1234F|XXXXX\d{4}X|AAAAA0000A|0000000000|[A-Z]{5}(?:0000|1234|9999)[A-Z])[0-9A-Z]{3}\b",
    re.IGNORECASE,
)
_FAKE_MARKER_RE = re.compile(
    r"(?:\(\s*DEMO\s*\)|\bDEMO\s+(?:INVOICE|BILL|RECEIPT|COORDINATOR|MODE)\b"
    r"|\b(?:DUMMY\s+(?:INVOICE|BILL)|FAKE\s+(?:INVOICE|BILL)|SPECIMEN"
    r"|SAMPLE\s+(?:INVOICE|BILL)|TEST\s+(?:INVOICE|BILL)|FOR\s+TESTING"
    r"|AI[\s-]+GENERATED|SYNTHETIC\s+(?:INVOICE|BILL)|LOREM\s+IPSUM"
    r"|NOT\s+A\s+VALID\s+(?:INVOICE|BILL)|NOT\s+FOR\s+PAYMENT"
    r"|123\s+MAIN\s+ST(?:REET)?|123\s+ANY\s+ST(?:REET)?|YOUR\s+COMPANY|COMPANY\s+NAME"
    r"|EXAMPLE\.COM|TEST@TEST\.COM)\b)",
    re.IGNORECASE,
)
_NON_COMMERCIAL_DOC_RE = re.compile(
    r"\b(?:STUDENT\s*ID|STUDENT\s*NAME|STUDENT\s*COPY|COLLEGE\s*(?:NAME|CODE)"
    r"|MARKS\s*:|COMBINATION\s*:|HALL\s*TICKET|ADMIT\s*CARD|MARKSHEET"
    r"|SEMESTER|ROLL\s*NO|ADMISSION\s*(?:FORM|SLIP|RECEIPT|ACKNOWLEDGEMENT)"
    r"|SALARY\s*SLIP|PAYSLIP|BANK\s*STATEMENT|AADHAAR|PASSPORT"
    r"|DRIVING\s*LICEN[CS]E|ELECTRICITY\s*BILL|WATER\s*BILL|BOARDING\s*PASS)\b",
    re.IGNORECASE,
)
_DUMMY_PHONE_RE = re.compile(
    r"\b(?:1234567890|9876543210|9123456789|0000000000|9999999999)\b"
)
_SUBTOTAL_RE = re.compile(
    r"\b(?:SUB\s*TOTAL|SUBTOTAL|TAXABLE\s*(?:VALUE|AMOUNT))\b[^0-9A-Za-z\n|]{0,14}(?:RS\.?|INR|₹)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)",
    re.IGNORECASE,
)
_TAX_LINE_RE = re.compile(
    r"\b(?:CGST|SGST|IGST)\b(?:[^0-9\n|]{0,6}\(?\s*\d{1,2}(?:\.\d{1,2})?\s*%\s*\)?)?[^0-9\n|]{0,12}([0-9][0-9,]*(?:\.[0-9]{1,2})?)(?=\s*(?:\||$))",
    re.IGNORECASE,
)
_AI_OR_EDITOR_SIGNATURES = (
    "chatgpt",
    "openai",
    "dall-e",
    "dall·e",
    "midjourney",
    "stable diffusion",
    "comfyui",
    "automatic1111",
    "imagen",
    "adobe firefly",
    "ideogram",
    "leonardo.ai",
    "gemini ai",
    "generated by gemini",
    "synthid",
    "photoshop",
    "gimp",
    "canva",
    "pixlr",
    "sejda",
    "iloveimg",
)
_GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_VALID_GST_STATE_CODES = {f"{i:02d}" for i in range(1, 39)} | {"97", "99"}

_reader: Any = None
_reader_lock = threading.Lock()
_rapid_ocr: Any = None
_rapid_lock = threading.Lock()


def get_reader() -> Any:
    """Lazily initialize and return the singleton CPU EasyOCR reader if installed."""
    global _reader
    if easyocr is None:
        return None
    if _reader is None:
        with _reader_lock:
            if _reader is None:
                _reader = easyocr.Reader(["en"], gpu=False, verbose=False)
    return _reader


def get_rapid_ocr() -> Any:
    """Lazily initialize and return the singleton RapidOCR ONNX engine."""
    global _rapid_ocr
    if RapidOCR is None:
        return None
    if _rapid_ocr is None:
        with _rapid_lock:
            if _rapid_ocr is None:
                _rapid_ocr = RapidOCR()
    return _rapid_ocr


def _decode_orient_and_resize(image_bytes: bytes, max_width: int = 1200) -> np.ndarray:
    """Decode uploaded image bytes, auto-rotate landscape to portrait, and cap width."""
    raw = np.frombuffer(image_bytes, dtype=np.uint8)
    img = cv2.imdecode(raw, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("Unable to decode uploaded image bytes.")

    height, width = img.shape[:2]
    if width > height:
        img = cv2.rotate(img, cv2.ROTATE_90_CLOCKWISE)
        height, width = img.shape[:2]

    if width > max_width:
        scale = float(max_width) / float(width)
        new_height = max(1, int(round(height * scale)))
        img = cv2.resize(img, (max_width, new_height), interpolation=cv2.INTER_AREA)

    return img


def enhance_bill_image(image_bytes: bytes) -> np.ndarray:
    """Decode, auto-orient, resize, grayscale, and apply CLAHE to a bill image."""
    img = _decode_orient_and_resize(image_bytes, max_width=1200)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    return clahe.apply(gray)


def cluster_ocr_rows(
    detections: list[tuple[Any, str, float]],
    y_tolerance: int = 18,
    min_conf: float = 0.2,
) -> str:
    """Cluster OCR bounding boxes into top-to-bottom, left-to-right text rows."""
    items: list[tuple[float, float, str]] = []
    for bbox, text, conf in detections:
        cleaned = str(text).strip()
        if not cleaned or float(conf) < min_conf:
            continue
        xs = [float(pt[0]) for pt in bbox]
        ys = [float(pt[1]) for pt in bbox]
        x_left = min(xs)
        y_center = sum(ys) / len(ys)
        items.append((y_center, x_left, cleaned))

    if not items:
        return ""

    items.sort(key=lambda entry: entry[0])
    rows: list[list[tuple[float, float, str]]] = []
    current_row: list[tuple[float, float, str]] = [items[0]]
    anchor_y = items[0][0]

    for item in items[1:]:
        if abs(item[0] - anchor_y) <= y_tolerance:
            current_row.append(item)
            anchor_y = sum(r[0] for r in current_row) / len(current_row)
        else:
            rows.append(current_row)
            current_row = [item]
            anchor_y = item[0]
    rows.append(current_row)

    formatted_rows = []
    for row in rows:
        row.sort(key=lambda entry: entry[1])
        formatted_rows.append(" ".join(entry[2] for entry in row))

    return " | ".join(formatted_rows)


def _run_rapid_ocr(img: np.ndarray) -> str:
    """Run RapidOCR on an image array and format detections into aligned rows."""
    rapid = get_rapid_ocr()
    if rapid is None:
        return ""
    res, _ = rapid(img)
    if not res:
        return ""
    detections = [(bbox, text, float(conf)) for bbox, text, conf in res]
    return cluster_ocr_rows(detections, y_tolerance=18, min_conf=0.2)


def _extract_image_text(image_bytes: bytes) -> str:
    """Extract layout-aligned text from an image using RapidOCR, then CLAHE/EasyOCR."""
    color_img = _decode_orient_and_resize(image_bytes, max_width=1200)
    text = _run_rapid_ocr(color_img)
    if len(text.strip()) >= 25:
        return text

    enhanced_img = enhance_bill_image(image_bytes)
    text = _run_rapid_ocr(enhanced_img)
    if len(text.strip()) >= 25:
        return text

    reader = get_reader()
    if reader is None:
        return text
    detections = reader.readtext(enhanced_img, detail=1, workers=0)
    return cluster_ocr_rows(detections, y_tolerance=18, min_conf=0.2)


def extract_text_from_pdf(pdf_bytes: bytes, max_pages: int = 3) -> tuple[str, bool]:
    """Extract text from digital PDFs via PyMuPDF words, falling back to OCR on scanned PDFs."""
    if pymupdf is None:
        raise ValueError("PDF support requires pymupdf to be installed.")
    try:
        doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:
        raise ValueError(f"Unable to open uploaded PDF: {exc}") from exc

    try:
        if doc.page_count == 0:
            raise ValueError("Uploaded PDF has no pages.")

        # 1. Fast native text + 2D word-box layout extraction for computer-generated PDFs
        page_texts: list[str] = []
        for page in doc[:max_pages]:
            words = page.get_text("words")
            if not words:
                continue
            detections = [
                ([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], word, 1.0)
                for x0, y0, x1, y1, word, *_ in words
                if str(word).strip()
            ]
            row_text = cluster_ocr_rows(detections, y_tolerance=10, min_conf=0.0)
            if row_text:
                page_texts.append(row_text)

        combined_native = " | ".join(page_texts).strip()
        if len(combined_native) >= 25:
            return combined_native, True

        # 2. Scanned / image-only PDF fallback: render pages and run image OCR
        ocr_pages: list[str] = []
        for page in doc[:max_pages]:
            pix = page.get_pixmap(dpi=200)
            page_text = _extract_image_text(pix.tobytes("png"))
            if page_text.strip():
                ocr_pages.append(page_text.strip())
        return " | ".join(ocr_pages).strip(), False
    finally:
        doc.close()


def extract_bill_text_with_meta(file_bytes: bytes) -> tuple[str, bool]:
    """Extract layout-aligned text and return (text, is_digital_pdf)."""
    if file_bytes.lstrip().startswith(b"%PDF"):
        return extract_text_from_pdf(file_bytes)
    return _extract_image_text(file_bytes), False


def extract_bill_text(file_bytes: bytes) -> str:
    """Extract layout-aligned text from an uploaded image or PDF bill."""
    text, _ = extract_bill_text_with_meta(file_bytes)
    return text


def normalize_text(text: str) -> str:
    """Normalize whitespace and casing while preserving characters for fuzzy matching."""
    return " ".join(str(text or "").upper().split())


def extract_gstins(text: str) -> list[str]:
    """Extract strict 15-character Indian GSTIN numbers from bill text."""
    return list(dict.fromkeys(_GSTIN_RE.findall(normalize_text(text))))


def extract_date(text: str) -> str | None:
    """Extract the first date string from bill text if present."""
    raw = str(text or "")
    match = _DATE_RE.search(raw)
    if match:
        return match.group(1)
    labeled = _DATE_LABELED_RE.search(raw)
    if labeled:
        cleaned = labeled.group(1).translate(str.maketrans({"O": "0", "o": "0", "I": "1", "l": "1"}))
        return cleaned
    return None


def extract_items(text: str) -> list[str]:
    """Extract line-item names/descriptions from layout-aligned bill rows."""
    rows = [r.strip() for r in str(text or "").split("|") if r.strip()]
    if not rows:
        return []

    header_kw = ("PARTICULARS", "DESCRIPTION", "ITEM NAME", "QNTY", "QTY", "RATE")
    stop_kw = (
        "GRAND TOTAL",
        "GRANDTOTAL",
        "NET TOTAL",
        "NET AMOUNT",
        "AMOUNT PAYABLE",
        "TOTAL",
        "CGST",
        "SGST",
        "IGST",
        "THANK",
        "THANKS",
        "GOODS ONCE",
        "NO EXCHANGE",
        "NO REFUND",
        "FOR ",
        "TIME OF SALE",
    )
    meta_kw = ("GSTIN", "MOB", "PHONE", "INVOICE", "CASH BILL", "CASHBILL", "DATE", "TO.")

    found_header = False
    start_idx = 0
    for idx, row in enumerate(rows):
        if any(kw in row.upper() for kw in header_kw):
            start_idx = idx + 1
            found_header = True
            break
    if not found_header and len(rows) > 1:
        start_idx = 1

    items: list[str] = []
    for row in rows[start_idx:]:
        upper = row.upper()
        if any(kw in upper for kw in header_kw):
            continue
        if any(kw in upper for kw in stop_kw):
            if items or found_header:
                break
            continue
        if not found_header and (any(kw in upper for kw in meta_kw) or _GSTIN_RE.search(upper)):
            continue
        # Strip trailing quantity/rate/amount columns to surface the item name cleanly
        cleaned = re.sub(
            r"\s*(?:\bx\s*\d+(?:\s+\d+(?:[.,]\d{1,2})?)*|\s+\d+(?:[.,]\d{1,2})?(?:\s+\d+(?:[.,]\d{1,2})?)*)$",
            "",
            row,
            flags=re.IGNORECASE,
        ).strip(" .,:;-")
        if len(cleaned) >= 3 and sum(ch.isalpha() for ch in cleaned) >= 2:
            items.append(cleaned)

    return items


def extract_vendor_name(text: str) -> str | None:
    """Extract the most likely shop/vendor header row from layout-aligned bill text."""
    skip_tokens = (
        "GSTIN",
        "MOB",
        "PHONE",
        "CASH BILL",
        "CASHBILL",
        "GST INVOICE",
        "GSTINVOICE",
        "INVOICE",
        "DATE",
        "NAMAH",
        "PARTICULARS",
    )
    biz_keywords = (
        "ENTERPRISES",
        "NOVELTIES",
        "TRADERS",
        "ELECTRONICS",
        "HARDWARE",
        "SERVICES",
        "MART",
        "STORES",
        "TOOLS",
        "PVT",
        "LTD",
        "LLP",
        "AGENCY",
        "SUPPLIERS",
        "CATERING",
        "VISUALS",
        "DECOR",
    )
    candidates: list[str] = []
    for row in str(text or "").split("|")[:6]:
        cleaned = re.sub(r"\b(?:GSTIN|MOB\.?|PH(?:ONE)?)\s*[:.]?\s*\S+.*$", "", row, flags=re.IGNORECASE).strip(" ,;:-")
        upper = cleaned.upper()
        if len(cleaned) < 4 or not any(ch.isalpha() for ch in cleaned):
            continue
        if any(tok in upper for tok in skip_tokens) and len(cleaned.split()) <= 4:
            continue
        if _GSTIN_RE.search(upper) and len(cleaned) <= 22:
            continue
        candidates.append(cleaned)

    for cand in candidates:
        if any(kw in cand.upper() for kw in biz_keywords):
            return cand
    return candidates[0] if candidates else None


def _is_valid_bill_id(token: str) -> bool:
    """Return True if token looks like an invoice/bill ID and not a year (2000-2035)."""
    tok = token.strip(".:#-/_").upper()
    if len(tok) < 3 or sum(ch.isdigit() for ch in tok) < 2:
        return False
    if tok.startswith("FY"):
        return False
    if tok.isdigit() and 2000 <= int(tok) <= 2035:
        return False
    return True


def extract_invoice_ids(text: str) -> list[str]:
    """Extract candidate invoice/bill IDs while filtering out calendar years."""
    upper = _PHONE_RE.sub(" ", normalize_text(text))
    candidates: list[str] = []
    for match in _ID_LABELED_RE.findall(upper):
        if _is_valid_bill_id(match):
            candidates.append(match.strip(".:#-/_"))
    for match in _ID_TOKEN_RE.findall(upper):
        if _is_valid_bill_id(match):
            candidates.append(match.strip(".:#-/_"))
    if not candidates:
        # Handwritten Indian bills often stamp the bill number on its own row near the header
        rows = [r.strip() for r in upper.split("|") if r.strip()]
        header_rows = rows[: max(1, min(len(rows) - 1, len(rows) // 2))]
        header_part = " | ".join(header_rows)
        for match in _STANDALONE_BILL_NO_RE.findall(header_part):
            if _is_valid_bill_id(match):
                candidates.append(match)
    return list(dict.fromkeys(candidates))


def is_valid_gstin_structure(gstin: str) -> tuple[bool, str | None]:
    """Validate the standard 15-character Indian GSTIN format and PAN entity type."""
    code = gstin.strip().upper()
    if len(code) != 15:
        return False, f"GSTIN '{code}' must be exactly 15 characters (got {len(code)})."
    if code[:2] not in _VALID_GST_STATE_CODES:
        return False, f"GSTIN '{code}' has invalid Indian state code '{code[:2]}'."
    if not code[2:7].isalpha() or not code[7:11].isdigit() or not code[11].isalpha():
        return False, f"GSTIN '{code}' has malformed 10-character PAN segment."
    if code[5] not in _VALID_PAN_ENTITY_TYPES:
        return False, f"GSTIN '{code}' has invalid PAN entity type character '{code[5]}'."
    if code[7:11] == "0000":
        return False, f"GSTIN '{code}' uses placeholder PAN digits '0000'."
    if code[12] == "0" or code[12] not in _GSTIN_CHARS:
        return False, f"GSTIN '{code}' has invalid registration count character '{code[12]}'."
    if code[13] != "Z":
        return False, f"GSTIN '{code}' must have 'Z' as its 14th character (got '{code[13]}')."
    if code[14] not in _GSTIN_CHARS:
        return False, f"GSTIN '{code}' has invalid check character '{code[14]}'."
    return True, None


def is_valid_gstin_checksum(gstin: str) -> bool:
    """Validate Indian 15-character GSTIN state code and CBIC MOD-36 check digit."""
    ok, _ = is_valid_gstin_structure(gstin)
    if not ok:
        return False
    code = gstin.strip().upper()
    total = 0
    for idx, ch in enumerate(code[:14]):
        val = _GSTIN_CHARS.index(ch)
        prod = val * (1 if idx % 2 == 0 else 2)
        total += (prod // 36) + (prod % 36)
    expected = _GSTIN_CHARS[(36 - (total % 36)) % 36]
    return code[14] == expected


def _inspect_metadata_signatures(file_bytes: bytes) -> list[str]:
    """Detect AI-generator or image/PDF editor signatures in file metadata."""
    meta_blobs: list[str] = []
    if file_bytes.lstrip().startswith(b"%PDF") and pymupdf is not None:
        try:
            doc = pymupdf.open(stream=file_bytes, filetype="pdf")
            meta_blobs.extend(str(v) for v in (doc.metadata or {}).values() if v)
            doc.close()
        except Exception:
            pass
    else:
        try:
            with Image.open(io.BytesIO(file_bytes)) as img:
                for key, val in (img.info or {}).items():
                    meta_blobs.append(f"{key}: {val}")
                exif = img.getexif()
                if exif:
                    for tag_id in (271, 272, 305, 315, 37510, 40092):
                        if tag_id in exif:
                            meta_blobs.append(str(exif[tag_id]))
        except Exception:
            pass

    combined_meta = " ".join(meta_blobs).lower()
    return [sig for sig in _AI_OR_EDITOR_SIGNATURES if sig in combined_meta]


def extract_phone(text: str) -> str | None:
    """Extract the first vendor phone number if present."""
    norm = normalize_text(text)
    m = _ANY_PHONE_RE.search(norm)
    if m:
        return m.group(0).strip()
    m_lbl = _PHONE_RE.search(norm)
    if m_lbl:
        digits = re.sub(r"[^\d+]", "", m_lbl.group(0))
        if len(digits) >= 8:
            return digits
    return None


def extract_tax_summary(text: str) -> dict[str, float | None]:
    """Extract subtotal, CGST, SGST, and IGST values if present."""
    norm = normalize_text(text)
    subtotal_vals = [float(v.replace(",", "")) for v in _SUBTOTAL_RE.findall(norm)]
    cgst_vals = [float(v.replace(",", "")) for v in _CGST_AMT_RE.findall(norm)]
    sgst_vals = [float(v.replace(",", "")) for v in _SGST_AMT_RE.findall(norm)]
    igst_vals = [float(v.replace(",", "")) for v in _IGST_AMT_RE.findall(norm)]
    return {
        "subtotal": round(subtotal_vals[-1], 2) if subtotal_vals else None,
        "cgst": round(sum(cgst_vals), 2) if cgst_vals else None,
        "sgst": round(sum(sgst_vals), 2) if sgst_vals else None,
        "igst": round(sum(igst_vals), 2) if igst_vals else None,
    }


def extract_line_item_amounts(text: str) -> list[float]:
    """Extract trailing monetary amounts from line-item rows (for sum cross-checks)."""
    rows = [r.strip() for r in str(text or "").split("|") if r.strip()]
    if len(rows) < 2:
        return []

    header_kw = ("PARTICULARS", "DESCRIPTION", "ITEM NAME", "QNTY", "QTY", "RATE")
    stop_kw = (
        "GRAND TOTAL",
        "GRANDTOTAL",
        "NET TOTAL",
        "NET AMOUNT",
        "AMOUNT PAYABLE",
        "SUB TOTAL",
        "SUBTOTAL",
        "TAXABLE",
        "TOTAL",
        "CGST",
        "SGST",
        "IGST",
        "THANK",
        "THANKS",
        "GOODS ONCE",
        "NO EXCHANGE",
        "NO REFUND",
        "TIME OF SALE",
    )
    meta_kw = ("GSTIN", "MOB", "PHONE", "INVOICE", "CASH BILL", "CASHBILL", "DATE", "ADDRESS", "EMAIL", "ROAD")

    found_header = False
    start_idx = 1
    for idx, row in enumerate(rows):
        if any(kw in row.upper() for kw in header_kw):
            start_idx = idx + 1
            found_header = True
            break

    amounts: list[float] = []
    for row in rows[start_idx:]:
        upper = row.upper()
        if any(kw in upper for kw in header_kw):
            continue
        if any(kw in upper for kw in stop_kw):
            if amounts or found_header:
                break
            continue
        if not found_header and (any(kw in upper for kw in meta_kw) or _GSTIN_RE.search(upper) or _DATE_RE.search(upper)):
            continue
        if sum(ch.isalpha() for ch in row) < 2:
            continue
        m_amt = _LINE_TRAILING_AMT_RE.search(row)
        if m_amt:
            try:
                val = float(m_amt.group(1).replace(",", ""))
                if 0 < val <= 10_000_000:
                    amounts.append(val)
            except ValueError:
                continue
    return amounts


def _check_date_validity(extracted_text: str, gstins: list[str]) -> tuple[str | None, str]:
    """Return (date_str, status) where status is 'valid', 'invalid', or 'missing'."""
    parsed_date = extract_date(extracted_text)
    if not parsed_date:
        return None, "missing"
    parts = re.split(r"[./-]", parsed_date)
    if len(parts) == 3 and all(p.isdigit() for p in parts):
        day_i, mon_i, yr_i = int(parts[0]), int(parts[1]), int(parts[2])
        if mon_i < 1 or mon_i > 12 or day_i < 1 or day_i > 31:
            return parsed_date, "invalid"
        if len(parts[2]) == 4 and (yr_i > 2028 or (gstins and yr_i < 2017)):
            return parsed_date, "invalid"
    return parsed_date, "valid"


def score_bill_correctness(
    file_bytes: bytes,
    extracted_text: str,
    is_digital_pdf: bool = False,
) -> dict[str, Any]:
    """Score how much an uploaded document looks like a complete, consistent bill (0-100)."""
    norm = normalize_text(extracted_text)
    gstins = extract_gstins(norm)
    invoice_ids = extract_invoice_ids(norm)
    vendor_name = extract_vendor_name(extracted_text)
    phone = extract_phone(extracted_text)
    items = extract_items(extracted_text)
    grand_total = extract_primary_amount(norm)
    tax_summary = extract_tax_summary(extracted_text)
    parsed_date, date_status = _check_date_validity(extracted_text, gstins)

    checks: list[dict[str, Any]] = []
    penalties: list[dict[str, Any]] = []
    has_critical_fail = False

    def add_check(
        key: str,
        label: str,
        points: int,
        max_points: int,
        status: str,
        detail: str,
    ) -> None:
        checks.append(
            {
                "key": key,
                "label": label,
                "points": points,
                "max_points": max_points,
                "status": status,
                "detail": detail,
            }
        )

    # 1. Readability & text density (10 pts)
    text_len = len(extracted_text.strip())
    if text_len >= 80:
        add_check("readability", "Text Readability", 10, 10, "PASS", f"Clear text extracted ({text_len} chars).")
    elif text_len >= 25:
        add_check("readability", "Text Readability", 5, 10, "WARN", f"Limited text extracted ({text_len} chars).")
    else:
        add_check("readability", "Text Readability", 0, 10, "FAIL", "Insufficient readable text (< 25 chars).")

    # 2. Commercial document & placeholder check (15 pts)
    doc_issues: list[str] = []
    is_non_commercial = bool(_NON_COMMERCIAL_DOC_RE.search(extracted_text))
    has_fake_marker = bool(_FAKE_MARKER_RE.search(extracted_text))
    has_dummy_pan = bool(_DUMMY_PAN_RE.search(norm))
    has_dummy_phone = bool(_DUMMY_PHONE_RE.search(norm))

    if is_non_commercial:
        doc_issues.append("Looks like a non-commercial document (student/academic/personal/utility record).")
        penalties.append({"label": "Non-commercial document", "points": -30})
        has_critical_fail = True
    if has_fake_marker:
        doc_issues.append("Contains demo/sample/placeholder wording.")
        penalties.append({"label": "Demo/placeholder wording", "points": -20})
        has_critical_fail = True
    if has_dummy_pan:
        doc_issues.append("Contains known dummy/placeholder GSTIN pattern.")
    if has_dummy_phone:
        doc_issues.append("Contains placeholder phone number.")
        penalties.append({"label": "Placeholder phone number", "points": -10})
        has_critical_fail = True

    if doc_issues:
        add_check("document_type", "Commercial Bill Check", 0, 15, "FAIL", " ".join(doc_issues))
    else:
        add_check("document_type", "Commercial Bill Check", 15, 15, "PASS", "Appears to be a commercial vendor bill.")

    # 3. Vendor & bill identifiers (20 pts: vendor 5, invoice ID 7, date 5, contact/GSTIN 3)
    id_pts = 0
    id_notes: list[str] = []
    if vendor_name:
        id_pts += 5
        id_notes.append(f"Vendor: {vendor_name}")
    else:
        id_notes.append("Vendor missing")

    if invoice_ids:
        id_pts += 7
        id_notes.append(f"Bill ID: {invoice_ids[0]}")
    else:
        id_notes.append("Bill ID missing")

    if date_status == "valid":
        id_pts += 5
        id_notes.append(f"Date: {parsed_date}")
    elif date_status == "invalid":
        id_notes.append(f"Implausible/invalid date: {parsed_date}")
        penalties.append({"label": "Invalid or implausible date", "points": -10})
        has_critical_fail = True
    else:
        id_notes.append("Date missing")

    has_real_phone = bool(phone) and not has_dummy_phone
    if gstins or has_real_phone:
        id_pts += 3
        id_notes.append("Contact/GSTIN present")
    else:
        id_notes.append("No phone or GSTIN")

    if not invoice_ids and not gstins and not has_real_phone:
        penalties.append({"label": "Missing all bill identifiers (ID, GSTIN, phone)", "points": -15})
        id_status = "FAIL"
        has_critical_fail = True
    elif id_pts >= 15:
        id_status = "PASS"
    else:
        id_status = "WARN"
    add_check("identifiers", "Vendor & Identifiers", id_pts, 20, id_status, "; ".join(id_notes) + ".")

    # 4. Amount & line items (20 pts: valid total 12, items 8)
    amt_pts = 0
    amt_notes: list[str] = []
    zero_total = has_zero_total(norm)
    if zero_total:
        amt_notes.append("Total/amount is 0 or 0.00")
        penalties.append({"label": "Zero total amount", "points": -25})
        has_critical_fail = True
    elif grand_total is not None and grand_total > 0:
        amt_pts += 12
        amt_notes.append(f"Total detected: Rs. {grand_total:g}")
    else:
        amt_notes.append("No valid total amount detected")

    if items:
        amt_pts += 8
        amt_notes.append(f"{len(items)} line item(s) detected")
    else:
        amt_notes.append("No line items detected")

    if zero_total or grand_total is None:
        amt_status = "FAIL"
    elif amt_pts == 20:
        amt_status = "PASS"
    else:
        amt_status = "WARN"
    add_check("amount_and_items", "Amount & Line Items", amt_pts, 20, amt_status, "; ".join(amt_notes) + ".")

    # 5. Math consistency (15 pts)
    math_errors: list[str] = []
    math_checks_run = 0

    subtotal_vals = [float(v.replace(",", "")) for v in _SUBTOTAL_RE.findall(norm)]
    tax_vals = [float(v.replace(",", "")) for v in _TAX_LINE_RE.findall(norm)]
    if subtotal_vals and grand_total is not None and grand_total > 0:
        math_checks_run += 1
        expected_total = subtotal_vals[-1] + sum(tax_vals)
        tol = 2.0 if is_digital_pdf else max(5.0, 0.05 * expected_total)
        if abs(expected_total - grand_total) > tol:
            math_errors.append(
                f"Subtotal + taxes ({expected_total:.2f}) != stated total ({grand_total:.2f})."
            )

    cgst_vals = [float(v.replace(",", "")) for v in _CGST_AMT_RE.findall(norm)]
    sgst_vals = [float(v.replace(",", "")) for v in _SGST_AMT_RE.findall(norm)]
    if cgst_vals and sgst_vals:
        math_checks_run += 1
        cgst_sum = sum(cgst_vals)
        sgst_sum = sum(sgst_vals)
        tax_tol = 2.0 if is_digital_pdf else max(2.0, 0.05 * max(cgst_sum, sgst_sum))
        if abs(cgst_sum - sgst_sum) > tax_tol:
            math_errors.append(f"Unequal CGST ({cgst_sum:.2f}) and SGST ({sgst_sum:.2f}).")

    # Check Qty x Rate = Line Amount on BOTH digital PDFs and OCR image bills
    qty_skip_kw = (
        "PARTICULARS",
        "SUBTOTAL",
        "SUB TOTAL",
        "TOTAL",
        "CGST",
        "SGST",
        "IGST",
        "GSTIN",
        "DATE",
        "INVOICE",
        "PHONE",
        "MOB",
        "ADDRESS",
    )
    for row in norm.split("|"):
        row_clean = row.strip()
        if any(skip in row_clean for skip in qty_skip_kw):
            continue
        m_line = _LINE_QTY_RATE_AMT_RE.search(row_clean)
        if m_line:
            qty = float(m_line.group(1))
            rate = float(m_line.group(2).replace(",", ""))
            line_amt = float(m_line.group(3).replace(",", ""))
            if 0 < qty <= 5000 and rate > 0 and line_amt > 0:
                math_checks_run += 1
                expected_line = qty * rate
                line_tol = max(2.0, 0.02 * line_amt) if is_digital_pdf else max(3.0, 0.03 * line_amt)
                if abs(expected_line - line_amt) > line_tol:
                    math_errors.append(
                        f"Line item {qty:g} x {rate:.2f} = {expected_line:.2f} != {line_amt:.2f}."
                    )
                    break

    # Check Sum of line items against Subtotal (or Grand Total when no Subtotal exists)
    item_amounts = extract_line_item_amounts(extracted_text)
    if len(item_amounts) >= 2:
        items_sum = round(sum(item_amounts), 2)
        sum_tol = 2.0 if is_digital_pdf else max(5.0, 0.05 * items_sum)
        if subtotal_vals:
            math_checks_run += 1
            if abs(items_sum - subtotal_vals[-1]) > sum_tol:
                math_errors.append(
                    f"Sum of line items ({items_sum:.2f}) != subtotal ({subtotal_vals[-1]:.2f})."
                )
        elif grand_total is not None and grand_total > 0:
            expected_from_items = items_sum + sum(tax_vals)
            math_checks_run += 1
            if abs(expected_from_items - grand_total) > sum_tol:
                if tax_vals:
                    math_errors.append(
                        f"Line items ({items_sum:.2f}) + taxes ({sum(tax_vals):.2f}) = {expected_from_items:.2f} != stated total ({grand_total:.2f})."
                    )
                else:
                    math_errors.append(
                        f"Sum of line items ({items_sum:.2f}) != stated total ({grand_total:.2f})."
                    )

    if math_errors:
        add_check("math", "Math Consistency", 0, 15, "FAIL", " ".join(math_errors))
        penalties.append({"label": "Invoice calculation mismatch", "points": -30})
        has_critical_fail = True
    elif math_checks_run > 0:
        add_check("math", "Math Consistency", 15, 15, "PASS", f"All {math_checks_run} arithmetic check(s) matched.")
    else:
        add_check("math", "Math Consistency", 10, 15, "INFO", "No subtotal/tax/qty-rate breakdown to cross-check.")

    # 6. GSTIN validity (10 pts)
    gstin_errors: list[str] = []
    for raw_gstin in _LABELED_GSTIN_RE.findall(norm):
        if sum(ch.isdigit() for ch in raw_gstin) >= 3:
            ok_fmt, fmt_err = is_valid_gstin_structure(raw_gstin)
            if not ok_fmt and fmt_err:
                gstin_errors.append(fmt_err)
                break
    for gstin_val in gstins:
        ok_fmt, fmt_err = is_valid_gstin_structure(gstin_val)
        if not ok_fmt and fmt_err:
            gstin_errors.append(fmt_err)
            break
    if is_digital_pdf:
        if ("TAX INVOICE" in norm or "GST INVOICE" in norm) and not gstins:
            gstin_errors.append("Digital GST/Tax Invoice is missing a valid 15-character GSTIN.")
        for gstin_val in gstins:
            if not is_valid_gstin_checksum(gstin_val):
                gstin_errors.append(f"Invalid GSTIN checksum ({gstin_val}).")
                break
    if gstins:
        gst_state = gstins[0][:2]
        for location, expected_state in _CITY_TO_STATE_CODE.items():
            if re.search(rf"\b{re.escape(location)}\b", norm):
                if gst_state != expected_state:
                    gstin_errors.append(
                        f"GSTIN state '{gst_state}' conflicts with location '{location}' (expected '{expected_state}')."
                    )
                break

    if gstin_errors:
        add_check("gstin", "GSTIN Check", 0, 10, "FAIL", " ".join(dict.fromkeys(gstin_errors)))
        penalties.append({"label": "GSTIN format/checksum/state issue", "points": -15})
        has_critical_fail = True
    elif gstins:
        add_check("gstin", "GSTIN Check", 10, 10, "PASS", f"GSTIN structure valid ({gstins[0]}).")
    else:
        add_check("gstin", "GSTIN Check", 6, 10, "INFO", "No GSTIN found (treated as non-GST/cash memo).")

    # 7. File metadata cleanliness (10 pts)
    meta_hits = _inspect_metadata_signatures(file_bytes)
    if meta_hits:
        add_check(
            "metadata",
            "File Metadata Check",
            0,
            10,
            "FAIL",
            f"Editor/AI software signature in metadata: {', '.join(meta_hits)}.",
        )
        penalties.append({"label": "AI/editor software metadata", "points": -15})
        has_critical_fail = True
    else:
        add_check("metadata", "File Metadata Check", 10, 10, "PASS", "No editor or AI generator tags in file metadata.")

    raw_score = sum(c["points"] for c in checks)
    penalty_total = sum(p["points"] for p in penalties)
    final_score = max(0, min(100, raw_score + penalty_total))

    # Any calculation mismatch must lower the percentage significantly and flag RED (LOW)
    if math_errors:
        final_score = min(final_score, 45)
        confidence_level = "LOW"
        summary = "Bill calculation does not match — flagged red. Manual verification required."
    elif final_score >= 80 and not has_critical_fail:
        confidence_level = "HIGH"
        summary = "Looks like a complete and consistent bill."
    elif final_score >= 50:
        confidence_level = "MEDIUM"
        summary = "Partially matches a standard bill — review flagged checks."
    else:
        confidence_level = "LOW"
        summary = "Low bill quality/consistency — manual verification recommended."

    return {
        "correctness_score": final_score,
        "raw_score": raw_score,
        "penalty_points": penalty_total,
        "confidence_level": confidence_level,
        "summary": summary,
        "has_warnings": any(c["status"] in {"FAIL", "WARN"} for c in checks),
        "checks": checks,
        "penalties": penalties,
        "extracted_fields": {
            "vendor_name": vendor_name,
            "invoice_id": invoice_ids[0] if invoice_ids else None,
            "all_invoice_ids": invoice_ids,
            "gstin": gstins[0] if gstins else None,
            "date": parsed_date,
            "phone": phone,
            "items": items,
            "amount": grand_total,
            **tax_summary,
            "source_type": "digital_pdf" if is_digital_pdf else "image_or_scanned_ocr",
        },
    }


def has_zero_total(text: str) -> bool:
    """Detect whether a bill explicitly declares a zero total/amount."""
    return bool(_ZERO_TOTAL_RE.search(normalize_text(text)))


def extract_primary_amount(text: str) -> float | None:
    """Extract the grand/total amount, falling back to the largest plausible currency value."""
    upper = normalize_text(text)
    if has_zero_total(upper):
        return 0.0

    total_matches: list[float] = []
    for row in upper.split("|"):
        if any(hdr in row for hdr in ("PARTICULARS", "RATE", "QNTY", "QTY")):
            continue
        for raw_val in _TOTAL_AMOUNT_RE.findall(row):
            try:
                val = float(raw_val.replace(",", "").replace("O", "0").replace("o", "0"))
                if val <= 10_000_000:
                    total_matches.append(val)
            except ValueError:
                continue
    if total_matches:
        return total_matches[-1]

    # Strip phone numbers, GSTINs, and invoice IDs before scanning fallback amounts
    scrubbed = _PHONE_RE.sub(" ", upper)
    scrubbed = _GSTIN_RE.sub(" ", scrubbed)
    scrubbed = _ID_LABELED_RE.sub(" ", scrubbed)
    for inv_id in extract_invoice_ids(upper):
        scrubbed = re.sub(rf"\b{re.escape(inv_id)}\b", " ", scrubbed)
    fallback_vals: list[float] = []
    for raw_val in _NUMBER_RE.findall(scrubbed):
        cleaned = raw_val.replace(",", "")
        if cleaned.isdigit() and 2000 <= int(cleaned) <= 2035:
            continue
        if cleaned.isdigit() and len(cleaned) >= 10:
            continue
        try:
            val = float(cleaned)
            if 0 < val <= 10_000_000:
                fallback_vals.append(val)
        except ValueError:
            continue

    if not fallback_vals:
        return None
    # Prefer a number that appears 2+ times at the bottom/summary if present
    counts: dict[float, int] = {}
    for val in fallback_vals:
        counts[val] = counts.get(val, 0) + 1
    repeated = [v for v, c in counts.items() if c >= 2 and v >= 10]
    if repeated:
        return max(repeated)
    return max(fallback_vals)


def compare_bill_similarity(incoming_text: str, reference_text: str) -> dict[str, Any]:
    """Compare two bills using deterministic fuzzy text & field matching (no ML model)."""
    inc_norm = normalize_text(incoming_text)
    ref_norm = normalize_text(reference_text)

    sort_sim = float(fuzz.token_sort_ratio(inc_norm, ref_norm))
    set_sim = float(fuzz.token_set_ratio(inc_norm, ref_norm))
    partial_sim = float(fuzz.partial_ratio(inc_norm, ref_norm))
    text_sim = (0.5 * sort_sim) + (0.5 * set_sim)

    inc_gstins = extract_gstins(inc_norm)
    ref_gstins = extract_gstins(ref_norm)
    gstin_match = bool(
        inc_gstins
        and ref_gstins
        and max(float(fuzz.ratio(g1, g2)) for g1 in inc_gstins for g2 in ref_gstins) >= 92.0
    )

    inc_ids = set(extract_invoice_ids(inc_norm))
    ref_ids = set(extract_invoice_ids(ref_norm))
    shared_ids = sorted(inc_ids & ref_ids)
    id_overlap = bool(shared_ids)

    inc_amt = extract_primary_amount(inc_norm)
    ref_amt = extract_primary_amount(ref_norm)
    amt_match = (
        inc_amt is not None and ref_amt is not None and abs(inc_amt - ref_amt) <= 1.0
    )
    len_ratio = float(min(len(inc_norm), len(ref_norm))) / float(
        max(len(inc_norm), len(ref_norm), 1)
    )

    if id_overlap and (gstin_match or set_sim >= 70.0):
        score = max(88.0, text_sim)
        reason = (
            "Same bill/invoice ID and matching bill text/GSTIN."
            if amt_match
            else "Same bill/invoice ID with different amount (possible edited duplicate)."
        )
        return {
            "is_duplicate": True,
            "match_percentage": round(score, 2),
            "shared_bill_id": shared_ids[0],
            "reason": reason,
        }

    if sort_sim >= 82.0 and set_sim >= 85.0 and len_ratio >= 0.65:
        return {
            "is_duplicate": True,
            "match_percentage": round(text_sim, 2),
            "shared_bill_id": shared_ids[0] if shared_ids else None,
            "reason": "Very high overall text similarity to an earlier bill.",
        }

    if partial_sim >= 90.0 and len_ratio >= 0.45 and (amt_match or gstin_match):
        return {
            "is_duplicate": True,
            "match_percentage": round(partial_sim, 2),
            "shared_bill_id": shared_ids[0] if shared_ids else None,
            "reason": "Cropped/partial match with same GSTIN or total amount.",
        }

    # Weighted non-duplicate similarity (kept below 65% unless strong signals align)
    weighted = (
        0.55 * text_sim
        + (15.0 if gstin_match else 0.0)
        + (15.0 if amt_match else 0.0)
        + (15.0 if id_overlap else 0.0)
    )
    return {
        "is_duplicate": False,
        "match_percentage": round(min(64.9, weighted), 2),
        "shared_bill_id": shared_ids[0] if shared_ids else None,
        "reason": "No strong duplicate match found.",
    }


def _parse_iso_date(raw_date: str | None) -> str | None:
    """Convert DD/MM/YYYY or DD-MM-YYYY into ISO YYYY-MM-DD when valid."""
    if not raw_date:
        return None
    parts = re.split(r"[./-]", raw_date.strip())
    if len(parts) != 3 or not all(p.isdigit() for p in parts):
        return None
    day_i, mon_i, yr_i = int(parts[0]), int(parts[1]), int(parts[2])
    if yr_i < 100:
        yr_i += 2000
    if not (1 <= mon_i <= 12 and 1 <= day_i <= 31 and 2000 <= yr_i <= 2035):
        return None
    return f"{yr_i:04d}-{mon_i:02d}-{day_i:02d}"


def build_expense_invoice_details(fields: dict[str, Any]) -> dict[str, Any]:
    """Format extracted bill fields to match EventHub Expense.invoiceDetails schema."""
    subtotal = fields.get("subtotal")
    cgst = fields.get("cgst") or 0.0
    sgst = fields.get("sgst") or 0.0
    igst = fields.get("igst") or 0.0
    gst_total = round(float(cgst) + float(sgst) + float(igst), 2)
    items_raw = fields.get("items") or []
    items = [{"name": str(name)[:160]} for name in items_raw]
    return {
        "vendorName": fields.get("vendor_name") or "",
        "invoiceNumber": fields.get("invoice_id") or "",
        "invoiceDate": _parse_iso_date(fields.get("date")),
        "items": items,
        "subtotal": round(float(subtotal), 2) if subtotal is not None else 0.0,
        "gst": gst_total,
        "totalAmount": round(float(fields["amount"]), 2) if fields.get("amount") is not None else 0.0,
        "currency": "INR",
    }
