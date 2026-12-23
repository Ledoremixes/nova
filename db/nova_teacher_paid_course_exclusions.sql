create table if not exists public.nova_teacher_paid_course_exclusions (
  payment_id uuid not null references public.pagamenti(id) on delete cascade,
  mese text not null check (mese ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  excluded_at timestamptz not null default now(),
  primary key (payment_id, mese)
);
comment on table public.nova_teacher_paid_course_exclusions is 'Quote già pagate senza corsi attivi, escluse dai compensi su decisione amministrativa; ripristinabili dalla sezione Insegnanti.';
create index if not exists nova_teacher_paid_course_exclusions_month on public.nova_teacher_paid_course_exclusions(mese);
alter table public.nova_teacher_paid_course_exclusions enable row level security;
revoke all on public.nova_teacher_paid_course_exclusions from public, anon, authenticated;
grant select, insert, update, delete on public.nova_teacher_paid_course_exclusions to service_role;
