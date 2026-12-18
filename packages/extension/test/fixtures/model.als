module fixture

sig Node { edges: set Node }
one sig Root extends Node {}
var sig Marked in Node {}

fact { Node in Root.*edges }
fact { no Marked; always Marked' = Marked + Marked.edges + Root }

pred show { some edges }
run show for 3

assert noSelfLoops { no n: Node | n in n.edges }
check noSelfLoops for 3

run spread { eventually Marked = Node } for 3 but 1..5 steps expect 1

check impossible { some Node } for 2
