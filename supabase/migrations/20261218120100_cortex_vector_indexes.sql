-- Approximate-nearest-neighbour indexes for the two RAG lookups.
--
-- match_cortex_memories() and match_cortex_chunks() order by
-- `embedding <=> query_embedding`, and neither table had an index on
-- `embedding` (pg_indexes showed only the primary keys), so every chat turn and
-- every Knowledge search scanned the user's whole corpus and sorted it. Both
-- columns are vector(768), which HNSW requires, so the index can be built now.
--
-- Cosine distance (`<=>`), so vector_cosine_ops. Built concurrently would need a
-- transaction-free connection the migration runner does not use; on a table this
-- size the plain build is instant, and `if not exists` keeps it re-runnable.
create index if not exists cortex_memories_embedding_idx
  on public.cortex_memories using hnsw (embedding vector_cosine_ops);

create index if not exists cortex_doc_chunks_embedding_idx
  on public.cortex_doc_chunks using hnsw (embedding vector_cosine_ops);

-- Both lookups also filter by user_id before the distance sort.
create index if not exists cortex_memories_user_idx on public.cortex_memories (user_id);
create index if not exists cortex_doc_chunks_user_idx on public.cortex_doc_chunks (user_id, doc_id);
