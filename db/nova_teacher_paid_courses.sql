create table public.nova_teacher_paid_courses (
  payment_id uuid not null references public.pagamenti(id) on delete cascade,
  corso_id uuid not null references public.corsi(id) on delete restrict,
  mese text not null check (mese ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  created_at timestamptz not null default now(),
  primary key (payment_id,corso_id)
);
comment on table public.nova_teacher_paid_courses is 'Ripartizione esplicita di quote incassate anche dopo la cessazione, solo per il calcolo dei compensi.';
create index nova_teacher_paid_courses_month on public.nova_teacher_paid_courses(mese);
create index nova_teacher_paid_courses_course on public.nova_teacher_paid_courses(corso_id);
alter table public.nova_teacher_paid_courses enable row level security;
revoke all on public.nova_teacher_paid_courses from public, anon, authenticated;
grant select on public.nova_teacher_paid_courses to service_role;
