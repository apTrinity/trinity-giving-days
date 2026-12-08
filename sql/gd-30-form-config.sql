-- Trinity Fund gift form editor (admin tab "Form editor"). Stores the wording and options staff change without a developer.
--   form_config          the PUBLISHED settings the public /give form reads (blank = the form's built-in wording and options)
--   form_config_history  the last 20 published versions, newest first, each { at, by, config }, for "Load this version"
-- Safe to run more than once. Until it is run, the form works exactly as before and the editor tab says so.
alter table public.gd_settings add column if not exists form_config jsonb;
alter table public.gd_settings add column if not exists form_config_history jsonb not null default '[]'::jsonb;
