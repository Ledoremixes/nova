-- Orchidea Allievi / Nova: iscrizioni agli stessi corsi in intervalli diversi.
-- Migrazione senza perdita di iscrizioni o di pagamenti.
-- Gli intervalli temporali sono [data_inizio, data_fine] (giorni inclusivi).
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;

-- L'unicità della coppia allievo/corso impediva la reiscrizione nei mesi successivi.
ALTER TABLE public.iscrizioni_corsi
  DROP CONSTRAINT IF EXISTS iscrizioni_corsi_tesseramento_id_corso_id_key;

-- Gli intervalli dello stesso allievo nello stesso corso NON possono sovrapporsi.
-- Le iscrizioni annullate restano memorizzate, ma non sono conteggiate.
ALTER TABLE public.iscrizioni_corsi
  ADD CONSTRAINT nova_iscrizioni_corsi_periodi_non_sovrapposti
  EXCLUDE USING gist (
    tesseramento_id WITH =,
    corso_id WITH =,
    daterange(
      COALESCE(data_inizio, data_iscrizione, DATE '1900-01-01'),
      COALESCE(data_fine, 'infinity'::date),
      '[]'
    ) WITH &&
  )
  WHERE (
    stato IS DISTINCT FROM 'annullato'
    AND stato IS DISTINCT FROM 'rimosso'
    AND stato IS DISTINCT FROM 'cancellato'
    AND stato IS DISTINCT FROM 'inactive'
    AND stato IS DISTINCT FROM 'non_attivo'
    AND (rinnovo_attivo IS DISTINCT FROM false OR data_fine IS NOT NULL)
  );

CREATE INDEX IF NOT EXISTS idx_nova_iscrizioni_storico_per_corso
  ON public.iscrizioni_corsi(tesseramento_id,corso_id,data_inizio,data_fine);

-- Accesso solo da server Nova autenticato, con la chiave service_role Orchidea.
-- SECURITY INVOKER: nessuna nuova via di bypass RLS per gli utenti finali.
CREATE OR REPLACE FUNCTION public.nova_cambia_corso_dal_mese(
  p_tesseramento_id uuid,
  p_corso_id uuid,
  p_mese date,
  p_attivo boolean,
  p_tariffa_mensile numeric DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start date;
  v_end date;
  v_existing public.iscrizioni_corsi%ROWTYPE;
  v_future public.iscrizioni_corsi%ROWTYPE;
  v_saved public.iscrizioni_corsi%ROWTYPE;
BEGIN
  IF p_tesseramento_id IS NULL OR p_corso_id IS NULL OR p_mese IS NULL OR p_attivo IS NULL THEN
    RAISE EXCEPTION 'Parametri iscrizione corso mancanti';
  END IF;
  IF p_mese <> date_trunc('month', p_mese)::date THEN
    RAISE EXCEPTION 'La decorrenza deve essere il primo giorno del mese';
  END IF;
  IF p_tariffa_mensile IS NOT NULL AND (p_tariffa_mensile < 0 OR p_tariffa_mensile > 10000) THEN
    RAISE EXCEPTION 'Quota mensile non valida';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tesseramenti WHERE id = p_tesseramento_id) THEN
    RAISE EXCEPTION 'Allievo non trovato';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.corsi WHERE id = p_corso_id) THEN
    RAISE EXCEPTION 'Corso non trovato';
  END IF;

  -- Un serializzatore per allievo protegge anche selezioni di corsi simultanee.
  PERFORM pg_advisory_xact_lock(hashtextextended('nova-corsi:' || p_tesseramento_id::text, 0));
  v_start := p_mese;
  v_end := (p_mese + INTERVAL '1 month' - INTERVAL '1 day')::date;

  SELECT * INTO v_existing FROM public.iscrizioni_corsi AS i
  WHERE i.tesseramento_id = p_tesseramento_id
    AND i.corso_id = p_corso_id
    AND (i.stato IS NULL OR i.stato NOT IN ('annullato','rimosso','cancellato','inactive','non_attivo'))
    AND (i.rinnovo_attivo IS DISTINCT FROM false OR i.data_fine IS NOT NULL)
    AND COALESCE(i.data_inizio,i.data_iscrizione,DATE '1900-01-01') <= v_end
    AND (i.data_fine IS NULL OR i.data_fine >= v_start)
  ORDER BY COALESCE(i.data_inizio,i.data_iscrizione,DATE '1900-01-01') DESC
  LIMIT 1 FOR UPDATE;

  IF p_attivo THEN
    IF v_existing.id IS NOT NULL THEN
      RETURN jsonb_build_object('id',v_existing.id,'changed',false,'reused',true);
    END IF;

    -- Se l'allievo era già iscritto a partire da un mese successivo,
    -- anticipiamo l'inizio di QUEL periodo: niente sovrapposizioni.
    SELECT * INTO v_future FROM public.iscrizioni_corsi AS i
    WHERE i.tesseramento_id = p_tesseramento_id
      AND i.corso_id = p_corso_id
      AND (i.stato IS NULL OR i.stato NOT IN ('annullato','rimosso','cancellato','inactive','non_attivo'))
      AND (i.rinnovo_attivo IS DISTINCT FROM false OR i.data_fine IS NOT NULL)
      AND COALESCE(i.data_inizio,i.data_iscrizione,DATE '1900-01-01') > v_end
    ORDER BY COALESCE(i.data_inizio,i.data_iscrizione,DATE '1900-01-01') ASC
    LIMIT 1 FOR UPDATE;

    IF v_future.id IS NOT NULL THEN
      UPDATE public.iscrizioni_corsi
      SET data_inizio = v_start,
          data_iscrizione = LEAST(COALESCE(data_iscrizione,v_start),v_start),
          updated_at = now()
      WHERE id = v_future.id
      RETURNING * INTO v_saved;
      RETURN jsonb_build_object('id',v_saved.id,'changed',true,'reused',true,'action','anticipata');
    END IF;

    INSERT INTO public.iscrizioni_corsi (
      corso_id, tesseramento_id, stato, data_iscrizione, data_inizio,
      tariffa_mensile, quota_allievo_mensile, tipo_pagamento, rinnovo_attivo
    ) VALUES (
      p_corso_id, p_tesseramento_id, 'attivo', v_start, v_start,
      p_tariffa_mensile, p_tariffa_mensile, 'mensile', true
    ) RETURNING * INTO v_saved;
    RETURN jsonb_build_object('id',v_saved.id,'changed',true,'reused',false,'action','aggiunta');
  END IF;

  -- Rimozione da questo mese: periodi precedenti immutati.
  IF v_existing.id IS NULL THEN
    RETURN jsonb_build_object('changed',false,'action','gia_assente');
  END IF;
  IF COALESCE(v_existing.data_inizio,v_existing.data_iscrizione,DATE '1900-01-01') >= v_start THEN
    -- Era stata creata in questo stesso mese: cancellazione logica senza
    -- eliminare i record eventualmente collegati ai pagamenti.
    UPDATE public.iscrizioni_corsi
       SET stato = 'annullato', updated_at = now()
     WHERE id = v_existing.id
    RETURNING * INTO v_saved;
  ELSE
    UPDATE public.iscrizioni_corsi
       SET data_fine = v_start - 1, updated_at = now()
     WHERE id = v_existing.id
    RETURNING * INTO v_saved;
  END IF;
  RETURN jsonb_build_object('id',v_saved.id,'changed',true,'action','rimossa');
END;
$$;

CREATE OR REPLACE FUNCTION public.nova_imposta_corsi_dal_mese(
  p_tesseramento_id uuid,
  p_mese date,
  p_corso_ids uuid[]
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_course uuid;
  v_desired uuid[] := ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(p_corso_ids,ARRAY[]::uuid[])) AS x WHERE x IS NOT NULL ORDER BY x);
  v_current uuid[];
  v_result jsonb;
  v_added integer := 0;
  v_removed integer := 0;
BEGIN
  IF p_tesseramento_id IS NULL OR p_mese IS NULL OR p_mese <> date_trunc('month',p_mese)::date THEN
    RAISE EXCEPTION 'Allievo o mese non valido';
  END IF;
  IF cardinality(v_desired) > 80 THEN RAISE EXCEPTION 'Troppi corsi nella selezione'; END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(v_desired) x
    WHERE NOT EXISTS (SELECT 1 FROM public.corsi c WHERE c.id=x)
  ) THEN RAISE EXCEPTION 'Uno dei corsi selezionati non esiste'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tesseramenti WHERE id=p_tesseramento_id) THEN
    RAISE EXCEPTION 'Allievo non trovato';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('nova-corsi:' || p_tesseramento_id::text, 0));
  SELECT COALESCE(array_agg(DISTINCT corso_id),ARRAY[]::uuid[]) INTO v_current
  FROM public.iscrizioni_corsi i
  WHERE i.tesseramento_id=p_tesseramento_id
    AND (i.stato IS NULL OR i.stato NOT IN ('annullato','rimosso','cancellato','inactive','non_attivo'))
    AND (i.rinnovo_attivo IS DISTINCT FROM false OR i.data_fine IS NOT NULL)
    AND COALESCE(i.data_inizio,i.data_iscrizione,DATE '1900-01-01') < p_mese + INTERVAL '1 month'
    AND (i.data_fine IS NULL OR i.data_fine >= p_mese);

  FOREACH v_course IN ARRAY v_current LOOP
    IF NOT v_course = ANY(v_desired) THEN
      v_result := public.nova_cambia_corso_dal_mese(p_tesseramento_id,v_course,p_mese,false);
      IF COALESCE((v_result->>'changed')::boolean,false) THEN v_removed := v_removed+1; END IF;
    END IF;
  END LOOP;
  FOREACH v_course IN ARRAY v_desired LOOP
    IF NOT v_course = ANY(v_current) THEN
      v_result := public.nova_cambia_corso_dal_mese(p_tesseramento_id,v_course,p_mese,true);
      IF COALESCE((v_result->>'changed')::boolean,false) THEN v_added := v_added+1; END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('changed',(v_added+v_removed)>0,'added',v_added,'removed',v_removed,'month',to_char(p_mese,'YYYY-MM'));
END;
$$;

REVOKE ALL ON FUNCTION public.nova_cambia_corso_dal_mese(uuid,uuid,date,boolean,numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nova_imposta_corsi_dal_mese(uuid,date,uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nova_cambia_corso_dal_mese(uuid,uuid,date,boolean,numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.nova_imposta_corsi_dal_mese(uuid,date,uuid[]) TO service_role;
