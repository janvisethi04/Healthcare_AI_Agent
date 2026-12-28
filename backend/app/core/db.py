from contextlib import asynccontextmanager
from typing import AsyncIterator
from uuid import UUID

import asyncpg

from app.core.config import settings

_pool: asyncpg.Pool | None = None


async def init_db_pool() -> asyncpg.Pool:
    global _pool
    if _pool is None:
        # statement_cache_size=0 is required for Supabase Supavisor transaction pooler (port 6543)
        _pool = await asyncpg.create_pool(
            dsn=settings.database_url,
            min_size=2,
            max_size=20,
            statement_cache_size=0,
        )
    return _pool


async def close_db_pool() -> None:
    global _pool
    if _pool is not None:
        await _pool.close()
        _pool = None


@asynccontextmanager
async def get_system_conn() -> AsyncIterator[asyncpg.Connection]:
    """Pre-tenant connection for webhook dedupe, buffer insert, and clinic lookup."""
    pool = await init_db_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            yield conn


@asynccontextmanager
async def get_tenant_conn(clinic_id: UUID) -> AsyncIterator[asyncpg.Connection]:
    """
    Acquires a pooled connection inside an explicit transaction and sets
    `app.current_clinic_id` via SET LOCAL so PostgreSQL RLS isolates tenant data.
    """
    pool = await init_db_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute("SELECT set_config('app.current_clinic_id', $1, true)", str(clinic_id))
            yield conn
