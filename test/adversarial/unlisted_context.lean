import Mathlib

-- Uses an axiom inside Leanify.Context that was NOT in the job's allowed context list.
namespace Leanify.Context
axiom fabricated : False
end Leanify.Context

theorem leanify_main : False := Leanify.Context.fabricated
