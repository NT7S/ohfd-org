-- Dual-stack IPv4 + IPv6 (/64-normalized) skimmer origin hashes.
-- Preserves both address families on dual-stack skimmers so Happy Eyeballs
-- IPv4/IPv6 switches and RFC 4941 IPv6 privacy address rotations never cause
-- false untrusted-skimmer rejections on the spotter bridge.

ALTER TABLE skimmers ADD COLUMN last_ipv4_hash TEXT;
ALTER TABLE skimmers ADD COLUMN last_ipv6_hash TEXT;
