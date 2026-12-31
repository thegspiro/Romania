-- 0026_record_party_alias (down)
--
-- Forgets which organization each spelling meant. Every government record
-- keeps its sender and recipient exactly as typed.
DROP TABLE IF EXISTS record_party_alias;
