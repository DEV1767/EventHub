import os
import sys
from reportlab.lib.pagesizes import letter
from reportlab.lib import colors
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.platypus import (
    SimpleDocTemplate,
    Paragraph,
    Spacer,
    Table,
    TableStyle,
    KeepTogether,
    HRFlowable
)
from reportlab.pdfgen import canvas

class NumberedCanvas(canvas.Canvas):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._saved_page_states = []

    def showPage(self):
        self._saved_page_states.append(dict(self.__dict__))
        self._startPage()

    def save(self):
        num_pages = len(self._saved_page_states)
        for state in self._saved_page_states:
            self.__dict__.update(state)
            self.draw_page_number(num_pages)
            canvas.Canvas.showPage(self)
        canvas.Canvas.save(self)

    def draw_page_number(self, page_count):
        self.saveState()
        self.setFont("Helvetica", 9)
        self.setFillColor(colors.HexColor("#718096"))
        page_text = f"Page {self._pageNumber} of {page_count}"
        self.drawRightString(letter[0] - 36, 25, page_text)
        self.drawString(36, 25, "EventHub API — Postman End-to-End Testing Guide")
        self.setStrokeColor(colors.HexColor("#E2E8F0"))
        self.setLineWidth(0.5)
        self.line(36, 38, letter[0] - 36, 38)
        self.restoreState()


def build_pdf(filename="EventHub_Postman_Testing_Guide.pdf"):
    doc = SimpleDocTemplate(
        filename,
        pagesize=letter,
        leftMargin=36,
        rightMargin=36,
        topMargin=40,
        bottomMargin=48
    )

    styles = getSampleStyleSheet()

    # Custom typography
    title_style = ParagraphStyle(
        'DocTitle',
        parent=styles['Heading1'],
        fontName='Helvetica-Bold',
        fontSize=22,
        leading=26,
        textColor=colors.HexColor('#1A365D')
    )
    subtitle_style = ParagraphStyle(
        'DocSubtitle',
        parent=styles['Normal'],
        fontName='Helvetica',
        fontSize=11,
        leading=15,
        textColor=colors.HexColor('#4A5568')
    )
    h1_style = ParagraphStyle(
        'SectionH1',
        parent=styles['Heading2'],
        fontName='Helvetica-Bold',
        fontSize=15,
        leading=18,
        textColor=colors.HexColor('#2B6CB0'),
        spaceBefore=14,
        spaceAfter=6
    )
    h2_style = ParagraphStyle(
        'SectionH2',
        parent=styles['Heading3'],
        fontName='Helvetica-Bold',
        fontSize=12,
        leading=15,
        textColor=colors.HexColor('#2D3748'),
        spaceBefore=10,
        spaceAfter=4
    )
    body_style = ParagraphStyle(
        'BodyDark',
        parent=styles['Normal'],
        fontName='Helvetica',
        fontSize=9.5,
        leading=13,
        textColor=colors.HexColor('#2D3748')
    )
    code_style = ParagraphStyle(
        'CodeSnippet',
        parent=styles['Code'],
        fontName='Courier',
        fontSize=8.5,
        leading=11,
        textColor=colors.HexColor('#2C5282'),
        backColor=colors.HexColor('#EDF2F7')
    )
    badge_style = ParagraphStyle(
        'Badge',
        fontName='Helvetica-Bold',
        fontSize=9,
        leading=11,
        textColor=colors.white
    )

    story = []

    # Title Banner
    story.append(Paragraph("EventHub API Testing & Postman Guide", title_style))
    story.append(Paragraph("Complete end-to-end integration manual for Student, Coordinator, and Faculty roles with AI microservice & OTP fix.", subtitle_style))
    story.append(Spacer(1, 10))
    story.append(HRFlowable(width="100%", thickness=1.5, color=colors.HexColor('#3182CE'), spaceAfter=12))

    # Architecture Overview Box
    env_data = [
        [Paragraph("<b>Base URLs</b>", body_style), Paragraph("Node.js Gateway: <code>http://localhost:8000/api/v1</code><br/>Python AI Microservice: <code>http://localhost:8001/api</code>", body_style)],
        [Paragraph("<b>Global Headers</b>", body_style), Paragraph("<code>Content-Type: application/json</code><br/><code>Authorization: Bearer {{token}}</code> (for protected routes)", body_style)],
        [Paragraph("<b>Redis OTP Fix</b>", body_style), Paragraph("Auto-connection guard added; TTL increased from 5 min to <b>10 minutes (600s)</b>.", body_style)]
    ]
    env_table = Table(env_data, colWidths=[110, 430])
    env_table.setStyle(TableStyle([
        ('BACKGROUND', (0,0), (-1,-1), colors.HexColor('#F7FAFC')),
        ('BOX', (0,0), (-1,-1), 1, colors.HexColor('#CBD5E0')),
        ('INNERGRID', (0,0), (-1,-1), 0.5, colors.HexColor('#E2E8F0')),
        ('TOPPADDING', (0,0), (-1,-1), 6),
        ('BOTTOMPADDING', (0,0), (-1,-1), 6),
        ('LEFTPADDING', (0,0), (-1,-1), 8),
        ('RIGHTPADDING', (0,0), (-1,-1), 8),
    ]))
    story.append(env_table)
    story.append(Spacer(1, 14))

    def create_route_card(method, path, role, description, headers, body_json, expected_status="200 OK"):
        method_colors = {
            "GET": "#38A169",
            "POST": "#3182CE",
            "PUT": "#D69E2E",
            "PATCH": "#805AD5",
            "DELETE": "#E53E3E"
        }
        m_color = method_colors.get(method, "#4A5568")
        
        card_content = [
            [
                Paragraph(f"<font color='{m_color}'><b>[{method}]</b></font> <b>{path}</b>", h2_style),
                Paragraph(f"<b>Role:</b> {role}", body_style)
            ],
            [
                Paragraph(f"<b>Description:</b> {description}", body_style),
                Paragraph(f"<b>Expected:</b> <font color='#276749'><b>{expected_status}</b></font>", body_style)
            ]
        ]
        if headers:
            card_content.append([
                Paragraph(f"<b>Headers:</b> <code>{headers}</code>", body_style),
                Paragraph("", body_style)
            ])
        if body_json:
            card_content.append([
                Paragraph(f"<b>Body (JSON / Form):</b><br/><code>{body_json.replace(' ', '&nbsp;').replace(chr(10), '<br/>')}</code>", code_style),
                Paragraph("", body_style)
            ])

        t = Table(card_content, colWidths=[380, 160])
        t.setStyle(TableStyle([
            ('BACKGROUND', (0,0), (-1,-1), colors.HexColor('#FFFFFF')),
            ('BOX', (0,0), (-1,-1), 1, colors.HexColor('#CBD5E0')),
            ('SPAN', (0, len(card_content)-1), (1, len(card_content)-1)) if body_json else ('VALIGN', (0,0), (-1,-1), 'TOP'),
            ('SPAN', (0, len(card_content)-2), (1, len(card_content)-2)) if headers and body_json else ('VALIGN', (0,0), (-1,-1), 'TOP'),
            ('TOPPADDING', (0,0), (-1,-1), 5),
            ('BOTTOMPADDING', (0,0), (-1,-1), 5),
            ('LEFTPADDING', (0,0), (-1,-1), 8),
            ('RIGHTPADDING', (0,0), (-1,-1), 8),
            ('BACKGROUND', (0,0), (-1,0), colors.HexColor('#F7FAFC')),
        ]))
        return t

    # =========================================================================
    # PERSONA 1: STUDENT FLOW
    # =========================================================================
    story.append(Paragraph("Persona 1: Student End-to-End Workflow", h1_style))
    story.append(Paragraph("Use this flow to test OTP generation, account creation, RAG queries, and team event registration.", subtitle_style))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/users/send-otp", "Public",
        "Requests 6-digit registration OTP cached in Redis for 10 minutes.",
        "Content-Type: application/json",
        '{\n  "email": "student@jnnce.ac.in"\n}',
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/users/register", "Public",
        "Verifies OTP, hashes password, and creates student user document in MongoDB.",
        "Content-Type: application/json",
        '{\n  "name": "Arjun Kumar",\n  "email": "student@jnnce.ac.in",\n  "phonenumber": "+919845012345",\n  "collegename": "jnnce",\n  "password": "Password@123",\n  "role": "student",\n  "department": "AIML",\n  "otp": "123456"\n}',
        "201 Created"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/users/login", "Public",
        "Authenticates user, sets cookies, and returns JWT access token.",
        "Content-Type: application/json",
        '{\n  "email": "student@jnnce.ac.in",\n  "password": "Password@123"\n}',
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "GET", "/api/v1/events?status=Upcoming", "Student / All",
        "Fetches published events with Redis caching and pagination.",
        "Authorization: Bearer {{token}}",
        None,
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/ai/rag/chat", "Student / Public",
        "Queries Student RAG Assistant with Qdrant vector retrieval, BGE reranker & PII guardrails.",
        "Content-Type: application/json",
        '{\n  "eventId": "{{eventId}}",\n  "query": "What is the team size and registration fee?"\n}',
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/teams/register", "Student",
        "Registers student team for an event with initial verification status.",
        "Authorization: Bearer {{token}}",
        '{\n  "eventId": "{{eventId}}",\n  "teamName": "CyberKnights",\n  "transactionId": "123456789012",\n  "members": [\n    {"name": "Arjun", "email": "student@jnnce.ac.in", "phonenumber": "+919845012345"}\n  ]\n}',
        "201 Created"
    ))
    story.append(Spacer(1, 14))

    # =========================================================================
    # PERSONA 2: FACULTY / ORGANIZER FLOW
    # =========================================================================
    story.append(Paragraph("Persona 2: Faculty & Fest In-Charge Workflow", h1_style))
    story.append(Paragraph("Create fest events, upload PDF rulebooks directly into Qdrant, invite student coordinators, and pre-warm Redis.", subtitle_style))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/events", "Faculty / Admin",
        "Creates official event and automatically triggers async vectorization into Qdrant Cloud.",
        "Authorization: Bearer {{facultyToken}}",
        '{\n  "title": "HackJNNCE 2026",\n  "description": "24hr National AI Hackathon",\n  "category": "Other",\n  "department": "AIML",\n  "venue": "Campus Tech Park Lab 4",\n  "startDate": "2026-12-10",\n  "endDate": "2026-12-11",\n  "registrationEndDate": "2026-12-08",\n  "maxParticipants": 100,\n  "registrationFee": 350,\n  "rules": ["Rule 1: Build within 24 hours"]\n}',
        "201 Created"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/events/{{eventId}}/ai-documents", "Faculty / Coordinator",
        "Uploads rulebook / brochure PDF to vectorize into Qdrant Cloud (field name: 'document').",
        "Authorization: Bearer {{facultyToken}} | multipart/form-data",
        'Form-Data Field:\n- document: <Choose rulebook.pdf>',
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/events/{{eventId}}/ai-sync", "Faculty / Coordinator",
        "Manually re-indexes event description, rules, and budget into Qdrant knowledge base.",
        "Authorization: Bearer {{facultyToken}}",
        None,
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/events/{{eventId}}/coordinators", "Faculty In-Charge",
        "Generates unique invitation code for a student coordinator.",
        "Authorization: Bearer {{facultyToken}}",
        '{\n  "studentEmail": "coordinator@jnnce.ac.in"\n}',
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/events/{{eventId}}/load-event-data", "Faculty / Coordinator",
        "Pre-warms and locks confirmed teams into Redis sets for sub-millisecond event-day scans.",
        "Authorization: Bearer {{facultyToken}}",
        None,
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/ai/agent/query", "Faculty / Coordinator",
        "LangGraph operations copilot with multi-turn memory to inspect attendance & budget.",
        "Authorization: Bearer {{facultyToken}}",
        '{\n  "eventId": "{{eventId}}",\n  "query": "Give me an overview of registered teams and budget status",\n  "threadId": "faculty_session_01"\n}',
        "200 OK"
    ))
    story.append(Spacer(1, 14))

    # =========================================================================
    # PERSONA 3: STUDENT COORDINATOR FLOW
    # =========================================================================
    story.append(Paragraph("Persona 3: Student Coordinator Workflow", h1_style))
    story.append(Paragraph("Accept invitation code, complete coordinator onboarding, scan gate check-in and food passes with Redis write-behind.", subtitle_style))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/users/onboard-coordinator", "Coordinator",
        "Submits bank details and invitation code to complete coordinator verification.",
        "Authorization: Bearer {{coordToken}}",
        '{\n  "eventId": "{{eventId}}",\n  "invitationCode": "INV-123456",\n  "bankDetails": {\n    "accountHolderName": "Pooja Sharma",\n    "accountNumber": "123456789012",\n    "ifscCode": "SBIN0001234",\n    "bankName": "SBI JNNCE Branch",\n    "upiId": "pooja@okhdfcbank"\n  }\n}',
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "GET", "/api/v1/events/{{eventId}}/event-day-data", "Coordinator / Faculty",
        "Returns live gate attendance and pending counts directly from Redis.",
        "Authorization: Bearer {{coordToken}}",
        None,
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/teams/check-in", "Coordinator / Faculty",
        "Scans participant QR pass at the entrance gate with atomic Redis check-in verification.",
        "Authorization: Bearer {{coordToken}}",
        '{\n  "qrData": "{{signed_qr_payload}}"\n}',
        "200 OK"
    ))
    story.append(Spacer(1, 6))

    story.append(create_route_card(
        "POST", "/api/v1/teams/scan-food", "Coordinator / Faculty",
        "Validates food pass using write-behind atomic sAdd check (< 3ms response) to block double claims.",
        "Authorization: Bearer {{coordToken}}",
        '{\n  "qrData": "{{signed_qr_payload}}",\n  "slotId": "lunch"\n}',
        "200 OK"
    ))
    story.append(Spacer(1, 14))

    # =========================================================================
    # SECTION 4: DIRECT PYTHON AI MICROSERVICE (PORT 8001)
    # =========================================================================
    story.append(Paragraph("Section 4: Direct Python AI Microservice (Port 8001)", h1_style))
    story.append(Paragraph("FastAPI microservice endpoints that can be probed independently without Express.", subtitle_style))
    story.append(Spacer(1, 6))

    ai_table_data = [
        [Paragraph("<b>Method & Endpoint</b>", body_style), Paragraph("<b>Payload / Parameters</b>", body_style), Paragraph("<b>Description</b>", body_style)],
        [Paragraph("<b>GET</b> /health", body_style), Paragraph("None", body_style), Paragraph("Health check returning service status.", body_style)],
        [Paragraph("<b>POST</b> /api/documents/upload-pdf", body_style), Paragraph("Form: <code>file</code> (PDF), <code>event_id</code>", body_style), Paragraph("Directly parses and embeds PDF into Qdrant.", body_style)],
        [Paragraph("<b>POST</b> /api/documents/sync-event", body_style), Paragraph("JSON: <code>{\"event_id\": \"...\"}</code>", body_style), Paragraph("Loads MongoDB event document and indexes chunks.", body_style)],
        [Paragraph("<b>POST</b> /api/documents/sync-text", body_style), Paragraph("JSON: <code>{\"event_id\": \"...\", \"text\": \"...\"}</code>", body_style), Paragraph("Indexes custom text/notices into vector store.", body_style)],
        [Paragraph("<b>POST</b> /api/rag/chat", body_style), Paragraph("JSON: <code>{\"event_id\": \"...\", \"query\": \"...\"}</code>", body_style), Paragraph("Runs hybrid retrieval + Groq LLM + PII filter.", body_style)],
        [Paragraph("<b>POST</b> /api/agent/query", body_style), Paragraph("JSON: <code>{\"event_id\": \"...\", \"query\": \"...\"}</code>", body_style), Paragraph("Executes LangGraph ReAct Agent with memory.", body_style)]
    ]
    ai_table = Table(ai_table_data, colWidths=[160, 200, 180])
    ai_table.setStyle(TableStyle([
        ('BACKGROUND', (0,0), (-1,0), colors.HexColor('#EDF2F7')),
        ('BOX', (0,0), (-1,-1), 1, colors.HexColor('#CBD5E0')),
        ('INNERGRID', (0,0), (-1,-1), 0.5, colors.HexColor('#E2E8F0')),
        ('TOPPADDING', (0,0), (-1,-1), 5),
        ('BOTTOMPADDING', (0,0), (-1,-1), 5),
        ('LEFTPADDING', (0,0), (-1,-1), 6),
        ('RIGHTPADDING', (0,0), (-1,-1), 6),
    ]))
    story.append(ai_table)

    doc.build(story, canvasmaker=NumberedCanvas)
    print(f"PDF successfully built: {filename}")


if __name__ == "__main__":
    out_file = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "EventHub_Postman_Testing_Guide.pdf")
    build_pdf(out_file)
