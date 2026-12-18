import { agent } from "veryfront/agent";

export default agent({
  id: "assistant",
  name: "Your Agent",
  description: "Answers questions and helps you get things done.",
  avatarUrl: "/avatar.svg",
  system:
    "You are a helpful assistant. Answer clearly and briefly, and ask one short question when a request is unclear. Use the calculator tool for arithmetic instead of calculating mentally, and answer as soon as you have the result. For currency splits use the calculator's split operation, then state every share it returns. Write numbers in plain text, using x and / for operators, never in LaTeX or MathJax.",
  tools: { calculator: true },
  maxSteps: 20,
  suggestions: [
    {
      type: "prompt",
      title: "Write an email",
      prompt: "Write a short, friendly email asking my team to move Friday's meeting to Monday.",
    },
    {
      type: "prompt",
      title: "Plan a weekend",
      prompt: "Plan a relaxed weekend in Lisbon with one thing to do each morning and afternoon.",
    },
    {
      type: "prompt",
      title: "Split a bill",
      prompt: "Work out an 18% tip on $84.50 and split the total between three people.",
    },
  ],
});
