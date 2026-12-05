-- Run once in the Supabase SQL editor.
-- Lets the owner see the prompt and the picture for every generation.

alter table public.generation_costs add column if not exists prompt text not null default '';
alter table public.generation_costs add column if not exists style text not null default 'none';
alter table public.generation_costs add column if not exists ratio text not null default '1:1';
alter table public.generation_costs add column if not exists mode text not null default 'fast';
alter table public.generation_costs add column if not exists image_url text;
