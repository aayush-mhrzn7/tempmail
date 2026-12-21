# 1. Build the React app
FROM node:24-alpine AS frontend
WORKDIR /app
COPY frontend/package*.json ./
RUN npm install
COPY frontend/ ./
RUN npm run build

# 2. Run FastAPI (web + SMTP) and serve the built app
FROM python:3.12-slim
WORKDIR /app
COPY backend/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY backend/app ./app
COPY --from=frontend /app/dist ./static

RUN useradd --system --uid 1000 app && mkdir /data && chown app /data
USER app
ENV DB_PATH=/data/mail.db STATIC_DIR=/app/static SMTP_PORT=2525 PYTHONUNBUFFERED=1
EXPOSE 8000 2525
# One worker only: the SMTP server runs inside the app process.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
