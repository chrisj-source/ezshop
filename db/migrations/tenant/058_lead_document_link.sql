-- 058 — which document on the repair order is the copy of a lead's work order photo.
-- Built 22 Dec 2026, a0.8.28. It stops a photo being filed twice, and it is how
-- unlinking a lead takes its photos back off the file.

ALTER TABLE lead_documents ADD COLUMN ro_document_id BIGINT UNSIGNED NULL COMMENT 'the copy of this on the repair order';
