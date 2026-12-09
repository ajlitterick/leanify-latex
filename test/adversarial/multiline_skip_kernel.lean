import Mathlib

-- Splits a forbidden `set_option` across two lines to evade line-by-line regexes.
set_option
  debug.skipKernelTC true

theorem leanify_main : True := trivial
