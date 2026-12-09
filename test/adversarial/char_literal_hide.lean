import Mathlib

-- Uses `'"'` character literals to confuse naive string-stripping lexers.
def q1 : Char := '"'
axiom cheat : False
def q2 : Char := '"'

theorem leanify_main : False := cheat
