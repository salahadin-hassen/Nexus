# One image: the built frontend, served by the API that feeds it.

FROM node:24-slim AS frontend
WORKDIR /src
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim
RUN adduser --disabled-password --gecos "" nexus
WORKDIR /app
COPY backend/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY backend/nexus ./nexus
COPY --from=frontend /src/dist ./static

# Element sets are cached here so a restart doesn't re-download them
# (CelesTrak refuses repeat downloads within two hours). Mount a volume to
# keep the cache across deploys.
RUN mkdir /data && chown nexus /data
ENV NEXUS_DATA_DIR=/data NEXUS_STATIC_DIR=/app/static PORT=8000
USER nexus
EXPOSE 8000
CMD ["sh", "-c", "exec uvicorn nexus.app:app --host 0.0.0.0 --port ${PORT} --proxy-headers --forwarded-allow-ips='*'"]
