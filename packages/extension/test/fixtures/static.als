module static_fixture

abstract sig Person { parent: lone Person }
sig Man, Woman extends Person {}
one sig Eve in Woman {}

fact { no p: Person | p in p.^parent }

pred show { some parent }
run show for 3
