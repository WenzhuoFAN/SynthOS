FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY --chmod=0644 app.py billing_notice.py claude_access.py desktop_auth.py desktop_responses.py onboarding.py pricing.py profit.py profit_costs.py cash_ledger.py trial_access.py usage_display.py ./

USER 65532:65532
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--timeout-graceful-shutdown", "10"]
