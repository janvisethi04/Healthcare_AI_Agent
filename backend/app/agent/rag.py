from typing import Any
from uuid import UUID

from google import genai

from app.core.config import settings
from app.core.db import get_tenant_conn


async def search_clinic_faqs(clinic_id: UUID, query: str, top_k: int = 3) -> list[dict[str, Any]]:
    """
    Retrieves relevant clinic policies, parking, timings, and prep rules from `clinic_faqs`.
    Uses pgvector cosine similarity when embeddings exist, with an ILIKE keyword fallback.
    """
    async with get_tenant_conn(clinic_id) as conn:
        has_embeddings = await conn.fetchval(
            "SELECT EXISTS(SELECT 1 FROM clinic_faqs WHERE embedding IS NOT NULL)"
        )
        if has_embeddings and settings.gemini_api_key:
            client = genai.Client(api_key=settings.gemini_api_key)
            emb = client.models.embed_content(model="text-embedding-004", contents=query)
            vec = emb.embeddings[0].values
            vec_literal = "[" + ",".join(str(x) for x in vec) + "]"
            rows = await conn.fetch(
                """
                SELECT title, content
                FROM clinic_faqs
                WHERE embedding IS NOT NULL
                ORDER BY embedding <=> $1::vector
                LIMIT $2
                """,
                vec_literal,
                top_k,
            )
            return [dict(r) for r in rows]

        rows = await conn.fetch(
            """
            SELECT title, content
            FROM clinic_faqs
            WHERE title ILIKE '%' || $1 || '%' OR content ILIKE '%' || $1 || '%'
            LIMIT $2
            """,
            query,
            top_k,
        )
        return [dict(r) for r in rows]
