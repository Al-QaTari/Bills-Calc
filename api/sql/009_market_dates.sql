-- Use the same date key for ISO and DD/MM/YYYY source records.
create or replace function auction_date_key(input text) returns text
language sql immutable strict parallel safe as $$
  select case
    when btrim(input) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then btrim(input)
    when btrim(input) ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$' then
      substr(btrim(input), 7, 4) || '-' || substr(btrim(input), 4, 2) || '-' || substr(btrim(input), 1, 2)
    else null end
$$;

create index if not exists cbe_t_bills_tenor_date_key_idx
  on cbe_t_bills (tenor, auction_date_key(session_date) desc nulls last);
create index if not exists cbe_t_bills_date_key_idx
  on cbe_t_bills (auction_date_key(session_date) desc nulls last, tenor);
