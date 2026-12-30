-- Dual-stack ASN binding and per-family origin age tracking.
-- Allows unclaimed dual-stack skimmers (e.g. Happy Eyeballs switching between
-- IPv4 and IPv6 on the same ISP ASN) to populate their complementary address
-- family slot without overwriting the existing family or inheriting its trust age.

ALTER TABLE skimmers ADD COLUMN last_asn INTEGER;
ALTER TABLE skimmers ADD COLUMN ipv4_first_seen_ts INTEGER;
ALTER TABLE skimmers ADD COLUMN ipv6_first_seen_ts INTEGER;
