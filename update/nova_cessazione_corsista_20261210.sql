-- Cessazione corsista: disattiva il ruolo corsista e chiude tutte le iscrizioni
-- ancora valide dal mese scelto, senza alterare mesi precedenti o pagamenti.
CREATE OR REPLACE FUNCTION public.nova_cessa_corsista_dal_mese(
  p_tesseramento_id uuid,
  p_mese date
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_changed integer := 0;
  v_closed integer := 0;
  v_cancelled integer := 0;
BEGIN
  IF p_tesseramento_id IS NULL
    OR p_mese IS NULL
    OR p_mese <> date_trunc('month', p_mese)::date
    OR p_mese < DATE '2000-01-01'
    OR p_mese > DATE '2100-01-01'
  THEN
    RAISE EXCEPTION 'Seleziona un corsista e un mese di cessazione valido.';
  END IF;

  -- Usa lo stesso lock del gestore corsi per evitare sovrapposizioni.
  PERFORM pg_advisory_xact_lock(hashtextextended('nova-corsi:' || p_tesseramento_id::text, 0));

  IF NOT EXISTS (
    SELECT 1 FROM public.tesseramenti WHERE id = p_tesseramento_id FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'Tesserato non trovato.';
  END IF;

  -- Le iscrizioni iniziate prima del mese vengono chiuse all'ultimo giorno
  -- del mese precedente; le iscrizioni programmate per mesi futuri annullate.
  WITH closed AS (
    UPDATE public.iscrizioni_corsi AS ic
    SET
      data_fine = CASE
        WHEN COALESCE(ic.data_inizio, ic.data_iscrizione, DATE '1900-01-01') < p_mese
          THEN p_mese - 1
        ELSE ic.data_fine
      END,
      stato = CASE
        WHEN COALESCE(ic.data_inizio, ic.data_iscrizione, DATE '1900-01-01') >= p_mese
          THEN 'annullato'
        ELSE ic.stato
      END,
      rinnovo_attivo = false,
      updated_at = now()
    WHERE ic.tesseramento_id = p_tesseramento_id
      AND ic.stato IS DISTINCT FROM 'annullato'
      AND ic.stato IS DISTINCT FROM 'rimosso'
      AND ic.stato IS DISTINCT FROM 'cancellato'
      AND ic.stato IS DISTINCT FROM 'inactive'
      AND ic.stato IS DISTINCT FROM 'non_attivo'
      AND COALESCE(ic.data_fine, DATE '9999-12-31') >= p_mese
    RETURNING (COALESCE(ic.data_inizio, ic.data_iscrizione, DATE '1900-01-01') >= p_mese) AS was_future
  )
  SELECT COUNT(*)::integer,
         COUNT(*) FILTER (WHERE NOT was_future)::integer,
         COUNT(*) FILTER (WHERE was_future)::integer
    INTO v_changed, v_closed, v_cancelled
    FROM closed;

  UPDATE public.tesseramenti
    SET is_corsista = false, updated_at = now()
    WHERE id = p_tesseramento_id;

  -- Non cancella mai righe in pagamenti: il registro storico resta integro.
  RETURN jsonb_build_object(
    'ok', true,
    'student_id', p_tesseramento_id,
    'from_month', to_char(p_mese, 'YYYY-MM'),
    'closed_courses', v_closed,
    'cancelled_future_courses', v_cancelled,
    'total_changed', v_changed
  );
END;
$$;

REVOKE ALL ON FUNCTION public.nova_cessa_corsista_dal_mese(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nova_cessa_corsista_dal_mese(uuid,date)
  TO service_role;
