FROM python:3.14.6-slim

WORKDIR /app

RUN adduser --system --uid 1001 --home /home/exporter exporter

COPY --from=ghcr.io/astral-sh/uv:0.11.21 /uv /uvx /bin/

COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project --no-build

COPY src/ ./src/

USER 1001

ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONPATH="/app/src"

CMD ["python", "-m", "argo_workflows_exporter.main"]
