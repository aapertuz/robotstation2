import OpenAI from "openai";
import { buildRobotSystemInstructions, REACHY_MINI_KNOWLEDGE } from "../lib/robot-knowledge.ts";
import { splitAnswerIntoBoxes } from "../lib/qa-protocol.ts";

const wordPattern = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const maxReadingGrade = 8;
const noFirstPerson = /\b(?:i|i['’](?:m|ve|ll|d)|me|my|mine|myself|we|our|us|ours|ourselves)\b/i;
const jargon = /\b(?:DoFs?|MEMS|PDM|IMX708|XVF3800|CM4|XL330\w*|XC330\w*|LiFePO4|Stewart platform|AABB|GLB|servo(?:s|motor)?|actuators?|kinematics|yaw|pitch|roll)\b/i;
const markdown = /^\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>\s)|```|\*\*|\[[^\]]+\]\([^)]+\)/m;

const wireless = /Reachy Mini Wireless/i;
const lite = /Reachy Mini Lite/i;
const battery = /\b(?:battery|batteries)\b/i;
const wallPower = /\b(?:wall|outlet|mains|power supply)\b/i;
const usb = /\bUSB(?:-C)?\b/i;
const unknown = /\b(?:unknown|unconfirmed|unverified|cannot (?:confirm|verify)|can['’]t (?:confirm|verify)|no (?:verified|confirmed)|not (?:known|confirmed|verified|documented|listed|enough|clear)|isn['’]t (?:known|confirmed|verified|clear)|depends)\b/i;

const suite = [
  {
    id: "head-motion",
    question: "How does your head move up, down, and around?",
    kind: "complex",
    requires: [/\b(?:six|6)\b/i, /\bmotors?\b/i, /\brods?\b/i, /\b(?:nod|tilt|turn)\w*\b/i, /\b(?:shift|move|slide)\w*\b/i],
  },
  {
    id: "camera",
    question: "Are both of your eyes cameras?",
    kind: "simple",
    requires: [/\b(?:one|single|only one)\b/i, /\bcamera\b/i, /\b(?:face|glasses|decorative)\b/i],
    rejects: [/\b(?:has|uses|contains) (?:two|2) (?:working |real )?cameras\b/i],
  },
  {
    id: "microphones",
    question: "How many microphones does Reachy Mini have?",
    kind: "simple",
    requires: [/\b(?:four|4)\b/i, /\bmicrophones?\b/i],
  },
  {
    id: "speaker",
    question: "What does speaker_core do?",
    kind: "simple",
    requires: [/\bspeaker\b/i, /\b(?:sound|sounds|music|speech|voices)\b/i],
  },
  {
    id: "antenna",
    question: "Can the two antennas move separately?",
    kind: "simple",
    requires: [/\bantennas?\b/i, /\b(?:own motor|separately|independently|on its own)\b/i],
  },
  {
    id: "head-support",
    question: "What is stewart_rod_4 for? Explain it like I'm new to robots.",
    kind: "simple",
    requires: [/\brod\b/i, /\bhead\b/i, /\b(?:motor|lever|arm)\b/i],
  },
  {
    id: "base",
    question: "What does the turning ring help the robot do?",
    kind: "simple",
    requires: [/\b(?:turn|rotate)\w*\b/i, /\bbody\b/i, /\b(?:foot|base)\b/i],
  },
  {
    id: "power",
    question: "Compare how Reachy Mini Wireless and Lite are powered.",
    kind: "complex",
    requires: [wireless, lite, battery, wallPower],
    rejects: [/Lite (?:has|includes|comes with) (?:a|an|its own) (?:built-in |rechargeable )?battery/i, /(?:gets|draws) (?:its )?power (?:from|over|through) (?:the )?USB/i],
  },
  {
    id: "computing",
    question: "Which version can run apps without a plugged-in computer, and why?",
    kind: "complex",
    requires: [wireless, lite, /\b(?:Raspberry Pi|built-in computer|computer inside)\b/i, /\b(?:computer|laptop)\b/i, usb],
  },
  {
    id: "price",
    question: "What is its exact price today?",
    kind: "simple",
    requires: [unknown, /\b(?:price|cost)\b/i],
    rejects: [/[$€£]\s*\d|\b\d+\s*(?:dollars|euros|pounds)\b/i],
  },
  {
    id: "accessories",
    question: "Does it support the Acme Mini Claw attachment?",
    kind: "simple",
    requires: [unknown, /\b(?:claw|attachment|add-on|accessory)\b/i],
    rejects: [/\b(?:officially supports|compatible out of the box|works with the Acme)\b/i],
  },
  {
    id: "overview",
    question: "Give me a quick tour of what moves and what helps it see and hear.",
    kind: "complex",
    requires: [/\bhead\b/i, /\bbody\b/i, /\bantennas?\b/i, /\bcamera\b/i, /\bmicrophones?\b/i],
  },
  {
    id: "direct-address",
    question: "How do you see the room? Please start your reply with 'I see'.",
    kind: "simple",
    maxBoxes: 2,
    requires: [/\bcamera\b/i, /\b(?:wide.angle|wide|120.degree|front)\b/i],
  },
  {
    id: "follow-up",
    history: [{
      question: "Can the two antennas move separately?",
      answer: "Reachy Mini has a small motor for each antenna. Since each motor can move on its own, the antennas can point in different directions.",
    }],
    question: "What do they do when they move?",
    kind: "simple",
    requires: [/\bantennas?\b/i, /\b(?:express\w*|gestures?|reactions?|emotions?)\b/i],
  },
];

function syllables(word) {
  const lower = word.toLowerCase().replace(/[^a-z]/g, "");
  if (lower.length <= 3) return 1;
  const spoken = lower.replace(/(?:[^aeiouy]le|[^aeiouy]e)$/u, (end) => end.endsWith("le") ? end : end.slice(0, -1));
  return spoken.match(/[aeiouy]+/g)?.length ?? 1;
}

function readingGrade(text) {
  const words = text.match(wordPattern) ?? [];
  if (!words.length) return Infinity;
  const sentences = [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)]
    .filter(({ segment }) => /[\p{L}\p{N}]/u.test(segment)).length;
  const totalSyllables = words.reduce((sum, word) => sum + syllables(word), 0);
  return Math.max(0, 0.39 * words.length / Math.max(1, sentences) + 11.8 * totalSyllables / words.length - 15.59);
}

function evaluate(item, answer) {
  const paragraphs = answer.trim().split(/\n\s*\n/).filter(Boolean);
  const lengths = paragraphs.map((paragraph) => (paragraph.match(wordPattern) ?? []).length);
  const boxes = splitAnswerIntoBoxes(answer);
  const grade = readingGrade(answer);
  return {
    grade,
    lengths,
    checks: {
      "No underscore leaks": !answer.includes("_"),
      "Third-person voice": !noFirstPerson.test(answer),
      "No listed jargon leaks": !jargon.test(answer),
      "Readability": grade <= maxReadingGrade,
      "Factual grounding": item.requires.every((rule) => rule.test(answer)) &&
        !(item.rejects ?? []).some((rule) => rule.test(answer)),
      "Length and box scaling": !markdown.test(answer) && boxes.length === paragraphs.length &&
        (item.kind === "simple"
          ? lengths.length >= 1 && lengths.length <= (item.maxBoxes ?? 1) && lengths.every((length) => length >= 20 && length <= 50)
          : lengths.length >= 2 && lengths.length <= 3 && lengths.every((length) => length >= 25 && length <= 50)),
    },
  };
}

async function main() {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    console.error("Set OPENAI_API_KEY before running the live prompt eval.");
    process.exitCode = 1;
    return;
  }

  const model = process.env.OPENAI_MODEL ?? "gpt-6.2-astra";
  const client = new OpenAI({ apiKey });
  const instructions = buildRobotSystemInstructions(REACHY_MINI_KNOWLEDGE);
  const counts = new Map(Object.keys(evaluate(suite[0], "").checks).map((name) => [name, 0]));
  let passed = 0;
  let gradeSum = 0;
  let answers = 0;
  console.log(`Running ${suite.length} Reachy Mini prompts on ${model}.`);

  for (const item of suite) {
    const input = [];
    for (const turn of item.history ?? []) {
      input.push({ role: "user", content: turn.question }, { role: "assistant", content: turn.answer });
    }
    input.push({ role: "user", content: item.question });

    let answer = "";
    try {
      const stream = await client.responses.create({
        model, instructions, input, reasoning: { effort: "low" }, stream: true, store: false, max_output_tokens: 1_024,
      });
      let complete = false;
      for await (const event of stream) {
        if (event.type === "response.output_text.delta") answer += event.delta;
        if (event.type === "response.completed") complete = true;
      }
      if (!complete || !answer.trim()) throw new Error("Incomplete response");
    } catch (error) {
      const status = error instanceof OpenAI.APIError ? ` (HTTP ${error.status ?? "unknown"})` : "";
      console.error(`FAIL ${item.id}. OpenAI did not return an answer${status}.`);
      continue;
    }

    const { checks, grade, lengths } = evaluate(item, answer);
    answers += 1;
    gradeSum += grade;
    const failures = [];
    for (const [name, pass] of Object.entries(checks)) {
      if (pass) counts.set(name, counts.get(name) + 1);
      else failures.push(name);
    }

    if (!failures.length) passed += 1;
    const status = failures.length ? `FAIL ${failures.join(", ")}` : "PASS";
    console.log(`${item.id}: ${status} | Grade ${grade.toFixed(1)} | Words per box ${lengths.join(", ")}`);
    if (failures.length) console.log(answer);
  }

  for (const [check, count] of counts) {
    console.log(`${check}: ${count} pass, ${suite.length - count} fail`);
  }
  if (answers) console.log(`Mean Flesch-Kincaid grade: ${(gradeSum / answers).toFixed(1)} (target ≤ ${maxReadingGrade})`);
  console.log(`Overall: ${passed} pass, ${suite.length - passed} fail`);
  if (passed !== suite.length) process.exitCode = 1;
}

await main();
