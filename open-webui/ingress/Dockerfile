FROM synthos-source-web:base

COPY synthos_ingress.py /app/backend/open_webui/synthos_ingress.py
COPY synthos-web-catalog.patch /tmp/synthos-web-catalog.patch
RUN patch --batch --fuzz=0 -d /app -p1 -i /tmp/synthos-web-catalog.patch \
    && rm /tmp/synthos-web-catalog.patch \
    && grep -q 'uvicorn open_webui.main:app' /app/backend/start.sh \
    && sed -i 's/uvicorn open_webui.main:app/uvicorn open_webui.synthos_ingress:app/g' /app/backend/start.sh
