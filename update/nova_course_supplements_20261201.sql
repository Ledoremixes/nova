-- Quote integrative mensili per un corso, senza sovrascrivere trimestrali / annuali.
-- Tutte le funzioni sono SECURITY INVOKER, invocabili solo dal service role
-- tramite backend Nova che verifica l'utente; nessuna chiave nel browser.
CREATE UNIQUE INDEX IF NOT EXISTS nova_quota_aggiuntiva_unica_per_corso_mese
  ON public.pagamenti(tesseramento_id,corso_id,periodo)
  WHERE tipo='quota_aggiuntiva' AND corso_id IS NOT NULL AND periodo IS NOT NULL;

CREATE OR REPLACE FUNCTION public.nova_registra_quote_integrative(
  p_tesseramento_id uuid, p_corso_id uuid, p_inizio date,
  p_numero_mesi integer, p_importo_mese numeric,
  p_pagato boolean, p_metodo text, p_formula text, p_note text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path=public,pg_temp
AS $$
DECLARE
  v_month date;
  v_end date;
  v_i integer;
  v_existing public.pagamenti%ROWTYPE;
  v_saved public.pagamenti%ROWTYPE;
  v_course_name text;
  v_group uuid:=gen_random_uuid();
  v_ids uuid[]:=ARRAY[]::uuid[];
  v_state text;
BEGIN
  IF p_tesseramento_id IS NULL OR p_corso_id IS NULL OR p_inizio IS NULL
    OR p_inizio <> date_trunc('month',p_inizio)::date THEN
    RAISE EXCEPTION 'Allievo, corso o mese di competenza non validi';
  END IF;
  IF p_numero_mesi NOT BETWEEN 1 AND 12 THEN
    RAISE EXCEPTION 'Seleziona da 1 a 12 mesi';
  END IF;
  IF p_importo_mese IS NULL OR p_importo_mese <= 0 OR p_importo_mese > 10000
    OR round(p_importo_mese,2) <> p_importo_mese THEN
    RAISE EXCEPTION 'Importo mensile non valido';
  END IF;
  IF p_formula NOT IN ('singolo','conguaglio') THEN
    RAISE EXCEPTION 'Formula integrativa non riconosciuta';
  END IF;
  IF p_pagato IS NULL THEN RAISE EXCEPTION 'Indica se il pagamento è stato incassato'; END IF;
  IF p_pagato AND (p_metodo IS NULL OR length(trim(p_metodo)) < 2 OR length(p_metodo)>80) THEN
    RAISE EXCEPTION 'Seleziona il metodo di pagamento';
  END IF;
  IF length(COALESCE(p_note,'')) > 2000 THEN RAISE EXCEPTION 'Nota troppo lunga'; END IF;
  SELECT nome INTO v_course_name FROM public.corsi WHERE id=p_corso_id;
  IF v_course_name IS NULL THEN RAISE EXCEPTION 'Corso non trovato'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tesseramenti WHERE id=p_tesseramento_id) THEN
    RAISE EXCEPTION 'Corsista non trovato';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('nova-integrativa:'||p_tesseramento_id::text,0));
  FOR v_i IN 0..(p_numero_mesi-1) LOOP
    v_month:=(p_inizio+make_interval(months=>v_i))::date;
    v_end:=(v_month+interval '1 month'-interval '1 day')::date;
    IF NOT EXISTS (
      SELECT 1 FROM public.iscrizioni_corsi ic
      WHERE ic.tesseramento_id=p_tesseramento_id AND ic.corso_id=p_corso_id
        AND ic.stato NOT IN ('annullato','rimosso','cancellato','inactive','non_attivo')
        AND (ic.rinnovo_attivo IS DISTINCT FROM false OR ic.data_fine IS NOT NULL)
        AND COALESCE(ic.data_inizio,ic.data_iscrizione,DATE '1900-01-01') <= v_end
        AND (ic.data_fine IS NULL OR ic.data_fine >= v_month)
    ) THEN
      RAISE EXCEPTION 'Il corso % non risulta assegnato per %',v_course_name,to_char(v_month,'MM/YYYY');
    END IF;
    SELECT * INTO v_existing FROM public.pagamenti
    WHERE tesseramento_id=p_tesseramento_id AND corso_id=p_corso_id
      AND periodo=to_char(v_month,'YYYY-MM') AND tipo='quota_aggiuntiva'
    LIMIT 1 FOR UPDATE;

    v_state:=CASE WHEN p_pagato THEN 'pagato' ELSE 'da_pagare' END;
    IF v_existing.id IS NOT NULL THEN
      IF v_existing.stato='pagato' AND (v_existing.importo<>p_importo_mese
          OR p_pagato IS DISTINCT FROM true OR COALESCE(v_existing.nova_package_type,'') <> p_formula) THEN
        RAISE EXCEPTION 'Per % esiste già un incasso integrativo: modifica il pagamento dallo storico, non creare una seconda quota',
          to_char(v_month,'MM/YYYY');
      END IF;
      IF v_existing.stato='pagato' THEN
        v_ids:=array_append(v_ids,v_existing.id);
        CONTINUE;
      END IF;
      UPDATE public.pagamenti SET
        importo=p_importo_mese, stato=v_state,
        metodo=CASE WHEN p_pagato THEN p_metodo ELSE NULL END,
        pagato_il=CASE WHEN p_pagato THEN now() ELSE NULL END,
        data_pagamento=CASE WHEN p_pagato THEN current_date ELSE NULL END,
        descrizione=(CASE WHEN p_formula='singolo' THEN 'Mensile singolo · ' ELSE 'Conguaglio pacchetto mensile · ' END)||v_course_name,
        note=NULLIF(trim(COALESCE(p_note,'')),''),
        nova_package_name=(CASE WHEN p_formula='singolo' THEN 'Mensile singolo · ' ELSE 'Conguaglio mensile · ' END)||v_course_name,
        nova_package_type=p_formula, nova_package_total=p_importo_mese,
        nova_cash_amount=CASE WHEN p_pagato THEN p_importo_mese ELSE 0 END,
        nova_coverage_complete=p_pagato, updated_at=now()
      WHERE id=v_existing.id RETURNING * INTO v_saved;
    ELSE
      INSERT INTO public.pagamenti(
        tesseramento_id,corso_id,tipo,tipo_quota,periodo,mese,scadenza,importo,stato,metodo,
        descrizione,note,pagato_il,data_pagamento,nova_package_name,nova_package_type,
        nova_package_total,nova_package_duration_months,nova_payment_group_id,
        nova_coverage_from,nova_coverage_to,nova_coverage_complete,nova_cash_amount
      ) VALUES (
        p_tesseramento_id,p_corso_id,'quota_aggiuntiva','corso',to_char(v_month,'YYYY-MM'),
        v_month,v_end,p_importo_mese,v_state,CASE WHEN p_pagato THEN p_metodo ELSE NULL END,
        (CASE WHEN p_formula='singolo' THEN 'Mensile singolo · ' ELSE 'Conguaglio pacchetto mensile · ' END)||v_course_name,
        NULLIF(trim(COALESCE(p_note,'')),''),
        CASE WHEN p_pagato THEN now() ELSE NULL END, CASE WHEN p_pagato THEN current_date ELSE NULL END,
        (CASE WHEN p_formula='singolo' THEN 'Mensile singolo · ' ELSE 'Conguaglio mensile · ' END)||v_course_name,
        p_formula,p_importo_mese,1,v_group,v_month,v_end,p_pagato,
        CASE WHEN p_pagato THEN p_importo_mese ELSE 0 END
      ) RETURNING * INTO v_saved;
    END IF;
    v_ids:=array_append(v_ids,v_saved.id);
  END LOOP;
  RETURN jsonb_build_object('ids',v_ids,'months',p_numero_mesi,'paid',p_pagato,'total',p_importo_mese*p_numero_mesi);
END;
$$;

REVOKE ALL ON FUNCTION public.nova_registra_quote_integrative(uuid,uuid,date,integer,numeric,boolean,text,text,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.nova_registra_quote_integrative(uuid,uuid,date,integer,numeric,boolean,text,text,text)
  TO service_role;

-- Imposta corsi selezionati da un mese con fine facoltativa per i SOLI nuovi corsi,
-- in un'unica transazione (ad es. Lady Style ottobre-novembre, senza dicembre).
CREATE OR REPLACE FUNCTION public.nova_imposta_corsi_con_scadenza(
  p_tesseramento_id uuid, p_mese date, p_corso_ids uuid[], p_fino_al_mese date DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp
AS $$
DECLARE
  v_before uuid[];
  v_new uuid;
  v_next date;
  v_result jsonb;
  v_end_result jsonb;
BEGIN
  IF p_fino_al_mese IS NOT NULL AND (
    p_fino_al_mese < p_mese OR p_fino_al_mese <> date_trunc('month',p_fino_al_mese)::date
  ) THEN RAISE EXCEPTION 'Il mese finale deve essere uguale o successivo al mese iniziale'; END IF;
  SELECT COALESCE(array_agg(DISTINCT corso_id),ARRAY[]::uuid[]) INTO v_before
  FROM public.iscrizioni_corsi ic WHERE ic.tesseramento_id=p_tesseramento_id
    AND ic.stato NOT IN ('annullato','rimosso','cancellato','inactive','non_attivo')
    AND (ic.rinnovo_attivo IS DISTINCT FROM false OR ic.data_fine IS NOT NULL)
    AND COALESCE(ic.data_inizio,ic.data_iscrizione,DATE '1900-01-01') < p_mese+INTERVAL '1 month'
    AND (ic.data_fine IS NULL OR ic.data_fine >= p_mese);
  v_result:=public.nova_imposta_corsi_dal_mese(p_tesseramento_id,p_mese,p_corso_ids);
  IF p_fino_al_mese IS NOT NULL THEN
    v_next:=(p_fino_al_mese+interval '1 month')::date;
    FOR v_new IN SELECT DISTINCT x FROM unnest(p_corso_ids) x
      WHERE x IS NOT NULL AND NOT(x=ANY(v_before)) LOOP
      v_end_result:=public.nova_cambia_corso_dal_mese(p_tesseramento_id,v_new,v_next,false);
    END LOOP;
  END IF;
  RETURN v_result || jsonb_build_object('until',CASE WHEN p_fino_al_mese IS NULL THEN NULL ELSE to_char(p_fino_al_mese,'YYYY-MM') END);
END;
$$;
REVOKE ALL ON FUNCTION public.nova_imposta_corsi_con_scadenza(uuid,date,uuid[],date) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.nova_imposta_corsi_con_scadenza(uuid,date,uuid[],date) TO service_role;
