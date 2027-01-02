-- Origin IP hash for unclaimed ACDS node hijack resistance (shared with ohf2800.org)
ALTER TABLE acds_nodes ADD COLUMN last_ip_hash TEXT NOT NULL DEFAULT '';
