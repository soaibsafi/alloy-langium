/**
 * The metamodel view ("Show Metamodel"): one node per sig, "extends" and "in"
 * edges between them, and the fields as edges between sigs. A port of the
 * isMeta branch of edu.mit.csail.sdg.alloy4viz.StaticInstanceReader, working
 * on the metamodel XML (A4SolutionWriter.writeMetamodel) instead of on Sigs.
 */
import { AlloyAtom, AlloyInstance, AlloyModel, AlloyRelation, AlloySet, AlloyTuple, AlloyType, INT_MAX, INT_MIN } from './model';
import { tailThis, type AlloyTrace, type XmlSig, type XmlState } from './reader';

export function readMetamodel(xml: XmlState, command: string): AlloyTrace {
    const sigById = new Map(xml.sigs.map((s) => [s.id, s]));
    const sig2type = new Map<string, AlloyType>();
    const sig2atom = new Map<string, AlloyAtom>();
    const parents = new Map<string, AlloyType>();
    const atom2sets = new Map<string, { atom: AlloyAtom; sets: AlloySet[] }>();
    const exts: AlloyTuple[] = [];
    const mems: AlloyTuple[] = [];
    const ins: AlloyTuple[] = [];
    const eqs: AlloyTuple[] = [];
    const used = { abstract: false, one: false, lone: false, some: false, var: false, enum: false, enummem: false };
    const usedTypeNames = new Set<string>(['univ', 'Int', 'seq/Int', 'String']);

    const univ = xml.sigs.find((s) => s.label === 'univ');
    if (!univ) throw new Error('The metamodel has no univ sig.');
    const children = new Map<string, XmlSig[]>();
    for (const s of xml.sigs) {
        if (s.isPrim && s.parentId != null) children.set(s.parentId, [...(children.get(s.parentId) ?? []), s]);
    }

    const newType = (s: XmlSig): AlloyType => {
        let name = tailThis(s.label);
        while (usedTypeNames.has(name)) name += "'";
        usedTypeNames.add(name);
        return new AlloyType(name, { isOne: s.isOne, isAbstract: s.isAbstract, isPrivate: s.isPrivate, isMeta: s.isMeta, isEnum: s.isEnum, isVar: s.isVar });
    };

    const addAtom = (s: XmlSig, type: AlloyType): AlloyAtom => {
        const atom = new AlloyAtom(type, type === AlloyType.SEQINT ? INT_MIN : INT_MAX, s.label);
        atom2sets.set(atom.key, { atom, sets: [] });
        sig2atom.set(s.id, atom);
        return atom;
    };

    const mark = (atom: AlloyAtom, set: AlloySet, key: keyof typeof used) => {
        atom2sets.get(atom.key)!.sets.push(set);
        used[key] = true;
    };

    const isEnumMember = (s: XmlSig) => s.parentId != null && !!sigById.get(s.parentId)?.isEnum;

    const primMeta = (s: XmlSig): AlloyType => {
        const known = sig2type.get(s.id);
        if (known) return known;
        const type = s.label === 'univ' ? AlloyType.UNIV
            : s.label === 'Int' ? AlloyType.INT
                : s.label === 'seq/Int' ? AlloyType.SEQINT
                    : s.label === 'String' ? AlloyType.STRING
                        : newType(s);
        sig2type.set(s.id, type);
        const atom = addAtom(s, type);
        const parent = s.parentId != null ? sigById.get(s.parentId) : undefined;
        if (parent && parent.label !== 'univ') parents.set(type.name, primMeta(parent));
        if (parent) {
            primMeta(parent);
            (isEnumMember(s) ? mems : exts).push(new AlloyTuple([atom, sig2atom.get(parent.id)!]));
        }
        if (s.isEnum) mark(atom, AlloySet.ENUM, 'enum');
        else if (s.isAbstract) mark(atom, AlloySet.ABSTRACT, 'abstract');
        if (isEnumMember(s)) mark(atom, AlloySet.ENUMMEM, 'enummem');
        else if (s.isOne) mark(atom, AlloySet.ONE, 'one');
        if (s.isLone) mark(atom, AlloySet.LONE, 'lone');
        if (s.isSome) mark(atom, AlloySet.SOME, 'some');
        if (s.isVar) mark(atom, AlloySet.VAR, 'var');
        for (const c of children.get(s.id) ?? []) primMeta(c);
        return type;
    };

    const subsetMeta = (s: XmlSig): void => {
        if (sig2type.has(s.id)) return;
        const type = newType(s);
        sig2type.set(s.id, type);
        const atom = addAtom(s, type);
        parents.set(type.name, AlloyType.SET);
        for (const pid of s.parentIds) {
            const p = sigById.get(pid);
            if (!p) continue;
            if (p.isPrim) primMeta(p);
            else subsetMeta(p);
            (s.isExact ? eqs : ins).push(new AlloyTuple([atom, sig2atom.get(p.id)!]));
        }
        if (s.isOne) mark(atom, AlloySet.ONE, 'one');
        if (s.isLone) mark(atom, AlloySet.LONE, 'lone');
        if (s.isSome) mark(atom, AlloySet.SOME, 'some');
        if (s.isVar) mark(atom, AlloySet.VAR, 'var');
    };

    primMeta(univ);
    for (const s of xml.sigs) if (!s.isPrim) subsetMeta(s);

    // Fields: one relation per product type of the field's type, connecting the sigs.
    const rel2tuples = new Map<string, { rel: AlloyRelation; tuples: AlloyTuple[] }>();
    for (const f of xml.fields) {
        for (const fold of f.folds) {
            const types = fold.map((id) => sig2type.get(id) ?? primMeta(sigById.get(id)!));
            const atoms = fold.map((id) => sig2atom.get(id)!);
            if (types.length < 2 || atoms.some((a) => !a)) continue;
            const rel = new AlloyRelation(f.label, types, { isPrivate: f.flags.isPrivate, isVar: f.flags.isVar });
            rel2tuples.set(rel.key, { rel, tuples: [new AlloyTuple(atoms)] });
        }
    }
    const types = [...sig2type.values()];
    if (ins.length > 0 || eqs.length > 0) types.push(AlloyType.SET);
    if (ins.length > 0) rel2tuples.set(AlloyRelation.IN.key, { rel: AlloyRelation.IN, tuples: ins });
    if (eqs.length > 0) rel2tuples.set(AlloyRelation.EQ.key, { rel: AlloyRelation.EQ, tuples: eqs });

    // Built-in sigs are shown only when a field uses them (univ, String; Int and seq/Int together).
    const usedInFields = (atom: AlloyAtom | undefined) =>
        !!atom && [...rel2tuples.values()].some((e) => e.tuples.some((t) => t.atoms.some((a) => a.key === atom.key)));
    const drop = (...atoms: (AlloyAtom | undefined)[]) => {
        const keys = new Set(atoms.filter((a): a is AlloyAtom => !!a).map((a) => a.key));
        for (let i = exts.length - 1; i >= 0; i--) {
            if (exts[i].atoms.some((a) => keys.has(a.key))) exts.splice(i, 1);
        }
        for (const k of keys) atom2sets.delete(k);
    };
    const atomOf = (label: string) => {
        const s = xml.sigs.find((x) => x.label === label);
        return s ? sig2atom.get(s.id) : undefined;
    };
    const univAtom = atomOf('univ'), strAtom = atomOf('String'), intAtom = atomOf('Int'), seqAtom = atomOf('seq/Int');
    if (!usedInFields(univAtom)) drop(univAtom);
    if (!usedInFields(strAtom)) drop(strAtom);
    if (!usedInFields(intAtom) && !usedInFields(seqAtom)) drop(intAtom, seqAtom);
    if (exts.length > 0) rel2tuples.set(AlloyRelation.EXTENDS.key, { rel: AlloyRelation.EXTENDS, tuples: exts });
    if (mems.length > 0) rel2tuples.set(AlloyRelation.MEMBER.key, { rel: AlloyRelation.MEMBER, tuples: mems });

    const sets = [
        used.abstract && AlloySet.ABSTRACT, used.one && AlloySet.ONE, used.lone && AlloySet.LONE, used.some && AlloySet.SOME,
        used.var && AlloySet.VAR, used.enum && AlloySet.ENUM, used.enummem && AlloySet.ENUMMEM
    ].filter((s): s is AlloySet => !!s);
    const model = new AlloyModel(types, sets, [...rel2tuples.values()].map((e) => e.rel), new Set(), parents);
    const instance = new AlloyInstance(
        model,
        [...atom2sets.values()].map((e): [AlloyAtom, AlloySet[]] => [e.atom, e.sets]),
        [...rel2tuples.values()].map((e): [AlloyRelation, AlloyTuple[]] => [e.rel, e.tuples]),
        1,
        1,
        true
    );
    return { states: [instance], isTemporal: false, traceLength: 1, loopState: 0, command, bitwidth: xml.bitwidth, maxSeq: xml.maxSeq };
}
