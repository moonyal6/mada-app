-- Invoice amounts become exact decimals (#26, 26a).
--
-- invoices.total was a binary float, which can't hold most decimal amounts
-- exactly. It becomes numeric(12,2): scale 2 (halalas), so 0 to
-- 9,999,999,999.99. The API (lib/amount.ts) refuses any amount outside that
-- contract; this migration converts the rows already stored.
--
-- In order, inside the runner's one transaction:
--
-- 1. The guard. Under FORCE row-level security an owner that is neither a
--    superuser nor BYPASSRLS sees no invoice row, so steps 3 and 4 would
--    silently do nothing. It is refused, as 0004's to 0008's guards do.
--
-- 2. A lock. ACCESS EXCLUSIVE holds every read and write of invoices until
--    this transaction ends, so an old instance still serving during the
--    deploy can't add or change a row between the check, the items loop and
--    the type change. It is the lock step 5's ALTER takes anyway, taken up
--    front: a weaker lock here would be upgraded at step 5, and an old
--    instance's transaction that had read invoices and then tried to write
--    them would deadlock with it (40P01). Taking the strongest lock first
--    means no upgrade, so no cycle; it only waits for open readers to finish.
--    The table is small, so the hold is short.
--
-- 3. Unrepresentable totals. A NaN, an infinity, or a total that rounds to
--    10^10 or more has no numeric(12,2) value. The type change would convert
--    NaN silently and fail on the others with a bare overflow, so the
--    migration stops first with P0001, naming every such row. Nothing is
--    guessed: fix those rows by hand, then deploy again.
--
-- 4. Item amounts. items is text holding a JSON array of {desc, amount}. For
--    each row whose items is an array, each element that is an object with a
--    numeric amount gets that amount through float8 to numeric(12,2), the
--    same path step 5 takes for the total, so an item and its total round
--    alike. A row is rewritten only when some amount changed in value; it
--    then comes back as jsonb prints it (spaces after the separators, keys
--    possibly reordered, a duplicate key dropped). Every row runs in its own
--    subtransaction: if anything in it fails (text that isn't JSON, JSON that
--    jsonb refuses such as the escape for U+0000, nesting too deep, an amount
--    out of range), the row's items keep their text byte for byte and the
--    loop goes on. Such a row's item may then disagree with its rounded
--    total; that is accepted, since no real data is stored yet.
--
-- 5. The type change. Postgres reads each float to 15 significant digits
--    and rounds half away from zero: 0.30000000000000004 becomes 0.30,
--    150.505 becomes 150.51. NOT NULL, the default 0, the grants, row-level
--    security and the clinic_isolation policy are unchanged.
--
-- No CHECK constraint: the API is the one place amounts are validated.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. This migration converts every invoice row and would see none under row-level security. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

LOCK TABLE invoices IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(id, ', ' ORDER BY id COLLATE "C") INTO v_bad
  FROM invoices
  WHERE total = 'NaN'::float8
     OR total = 'Infinity'::float8
     OR total = '-Infinity'::float8
     OR abs(round(total::numeric, 2)) >= 10000000000;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'invoices.total cannot become numeric(12,2): these invoices have a total that is NaN, infinite, or 10^10 or more after rounding to 2 decimals: %. Fix them by hand, then deploy again.', v_bad;
  END IF;
END
$$;

DO $$
DECLARE
  v_row record;
  v_arr jsonb;
  v_elem jsonb;
  v_new numeric;
  v_changed boolean;
  v_i integer;
BEGIN
  FOR v_row IN SELECT id AS row_id, items AS row_items FROM invoices LOOP
    BEGIN
      v_arr := v_row.row_items::jsonb;
      IF jsonb_typeof(v_arr) = 'array' THEN
        v_changed := false;
        FOR v_i IN 0 .. jsonb_array_length(v_arr) - 1 LOOP
          v_elem := v_arr -> v_i;
          IF jsonb_typeof(v_elem) = 'object' AND jsonb_typeof(v_elem -> 'amount') = 'number' THEN
            v_new := (v_elem -> 'amount')::float8::numeric(12,2);
            IF v_new <> (v_elem -> 'amount')::numeric THEN
              v_arr := jsonb_set(v_arr, ARRAY[v_i::text, 'amount'], to_jsonb(v_new));
              v_changed := true;
            END IF;
          END IF;
        END LOOP;
        IF v_changed THEN
          UPDATE invoices SET items = v_arr::text WHERE id = v_row.row_id;
        END IF;
      END IF;
    EXCEPTION WHEN others THEN
      NULL;
    END;
  END LOOP;
END
$$;

ALTER TABLE invoices ALTER COLUMN total TYPE numeric(12,2);
