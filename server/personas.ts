/**
 * Synthetic learner archetypes for the QA swarm.
 * 10 distinct personas scaled to any swarm size 1..100 (pipeline enforces 5..100).
 */

export interface PersonaType {
  id: string;
  name: string;
  description: string;
  focusNotes: string;
}

export const PERSONA_TYPES: PersonaType[] = [
  {
    id: "rushed-ops-manager",
    name: "Rushed Ops Manager",
    description:
      "Runs the office, reads in a hurry, skim-checks for missing exceptions and unfair traps, wants clear feedback fast.",
    focusNotes:
      "Skims node text; flags unclear wording, rushed decisions, and any choice that looks telegraphed.",
  },
  {
    id: "literal-rule-follower",
    name: "Literal Rule-Follower",
    description:
      "Follows rules exactly as written, takes every exception and citation at face value, notices citation mismatches.",
    focusNotes: "Matches each choice against the policy text; flags citation mismatches and contradictions.",
  },
  {
    id: "adversarial-loophole-seeker",
    name: "Adversarial Loophole-Seeker",
    description:
      "Tries to game the scenario, hunts for missing safe harbors, loopholes, and ways to bypass the intended lesson.",
    focusNotes:
      "Probes missing safe harbors/exceptions; flags any path that dodges the rule the scenario should teach.",
  },
  {
    id: "distracted-new-hire",
    name: "Distracted New Hire",
    description:
      "New to the job, easily confused, misreads long nodes, may pick the wrong choice for the wrong reason.",
    focusNotes: "Flags confusing nodes, long paragraphs, and feedback that does not explain why a choice was wrong.",
  },
  {
    id: "non-native-english-learner",
    name: "Non-Native English Learner",
    description:
      "Reads English as an additional language; struggles with idioms, jargon, and dense subordinate clauses.",
    focusNotes:
      "Flags idioms, jargon, and complex sentences a non-native reader would misparse; wants plain language.",
  },
  {
    id: "compliance-auditor",
    name: "Compliance Auditor",
    description:
      "Audits every branch for policy accuracy, penalty consistency, and whether the scoring matches the policy severity.",
    focusNotes: "Checks scoring fairness against severities; flags unfair scoring and inaccurate policy claims.",
  },
  {
    id: "overconfident-veteran",
    name: "Over-Confident Veteran",
    description:
      "Experienced worker who assumes they already know the rules and resists corrections from feedback.",
    focusNotes: "Flags feedback that feels dismissive or preachy; checks that corrections respect experience.",
  },
  {
    id: "accessibility-first-learner",
    name: "Accessibility-First Learner",
    description:
      "Uses assistive technology and plain-language supports; needs instructions that work with screen readers and translations.",
    focusNotes:
      "Flags inaccessible phrasing, missing plain-language alternatives, and any node needing a human alternative.",
  },
  {
    id: "fast-clicker",
    name: "Fast Clicker",
    description:
      "Clicks quickly through choices without reading carefully; reveals which choices are too obvious or too tricky.",
    focusNotes: "Reveals telegraphed choices and unfair traps; flags any choice whose wrongness is invisible at speed.",
  },
  {
    id: "cautious-escalator",
    name: "Cautious Escalator",
    description:
      "Cautious employee who escalates before acting; checks whether the scenario teaches when to ask HR, legal, or a manager.",
    focusNotes:
      "Checks escalation paths and safe-harbor guidance; flags scenarios that punish asking for help.",
  },
];

/** Focus rotates by wave so later waves hunt different defect classes. */
const WAVE_FOCUS = [
  "Wave 1: structural defects — telegraphed choices, missing exceptions/safe harbors, unfair scoring.",
  "Wave 2: clarity defects — confusing wording, idioms/jargon, feedback that misleads non-native or new-hire readers.",
  "Wave 3: policy-accuracy defects — citation mismatches, severity/scoring drift, missing accommodations or escalation paths.",
];

export function waveFocusFor(waveIndex: number): string {
  return WAVE_FOCUS[Math.max(0, Math.min(WAVE_FOCUS.length - 1, waveIndex))];
}

export interface SwarmAgentAssignment {
  /** 1-based agent number in this run */
  index: number;
  personaId: string;
  personaName: string;
  /** 0-based wave (agents 1-10 = wave 0, 11-20 = wave 1, ...) */
  wave: number;
  focusNotes: string;
  waveFocus: string;
}

/**
 * Expand the 10 archetypes to a swarm of `count` agents (1..100), cycling
 * personas and rotating wave focus. Deterministic — same count, same roster.
 */
export function expandPersonas(count: number): SwarmAgentAssignment[] {
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new Error(`Swarm size must be an integer 1..100. Got: ${String(count)}.`);
  }
  const agents: SwarmAgentAssignment[] = [];
  for (let i = 0; i < count; i++) {
    const persona = PERSONA_TYPES[i % PERSONA_TYPES.length];
    const wave = Math.floor(i / 10);
    agents.push({
      index: i + 1,
      personaId: persona.id,
      personaName: persona.name,
      wave,
      focusNotes: persona.focusNotes,
      waveFocus: waveFocusFor(wave),
    });
  }
  return agents;
}

/**
 * Build the persona suffix appended AFTER the byte-identical swarm prefix
 * (system prompt + PolicyRuleSet JSON + SimulationGraph JSON).
 */
export function personaSuffixFor(agent: SwarmAgentAssignment): string {
  return [
    `--- PERSONA ASSIGNMENT (Agent #${agent.index}, wave ${agent.wave + 1}) ---`,
    `You are "${agent.personaName}" — a synthetic learner playtesting a compliance training simulation.`,
    agent.focusNotes,
    agent.waveFocus,
    "Play the scenario plausibly as this persona. Call submit_playtest_report exactly once with:",
    "- choiceIds: the ordered list of choice IDs you pick, starting at the start node.",
    "- bugs: every instructional-design or policy defect you find (telegraphed choices, missing",
    "  exceptions/safe harbors, unfair scoring, citation mismatches, clarity problems). Use an empty",
    "  array if you find none. Each bug: nodeId, optional choiceId, category, severity",
    "  (critical|major|minor), title, description.",
    "- summary: one short paragraph describing your playthrough and verdict.",
    "Pick a complete plausible path; do not invent node or choice IDs.",
  ].join("\n");
}
