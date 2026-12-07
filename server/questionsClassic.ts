import type { QuestionPoolItem } from "./questionMatching";

// Everyday prompts share tight numeric ranges even when they ask for different units.
export const CLASSIC_QUESTION_ITEMS: readonly QuestionPoolItem[] = [
  { id: "builtin-02-a", pool: "classic", matchGroup: "num_scale_10", angle: "weird", text: "How many doughnuts could you eat in one sitting?" },
  { id: "builtin-11-a", pool: "classic", matchGroup: "num_micro", angle: "pos", text: "How many pets have you had in your life?" },
  { id: "builtin-11-b", pool: "classic", matchGroup: "num_micro", angle: "pos", text: "How many houseplants are in your home?" },
  { id: "builtin-15-a", pool: "classic", matchGroup: "num_scale_10", angle: "neg", text: "How many movies do you watch in a month?" },
  { id: "builtin-17-b", pool: "classic", matchGroup: "num_scale_10", angle: "weird", text: "How many hats do you own?" },
  { id: "builtin-24-b", pool: "classic", matchGroup: "num_micro", angle: "pos", text: "How many phone numbers do you know by heart?" },

  { id: "builtin-03-a", pool: "classic", matchGroup: "num_teens", angle: "weird", text: "How old were you when you had your first crush?" },
  { id: "builtin-03-b", pool: "classic", matchGroup: "num_teens", angle: "pos", text: "How old were you when you got your first phone?" },
  { id: "builtin-22-a", pool: "classic", matchGroup: "num_teens", angle: "pos", text: "How old were you at your first concert?" },
  { id: "builtin-22-b", pool: "classic", matchGroup: "num_teens", angle: "weird", text: "How old were you on your first trip without your parents?" },

  { id: "builtin-05-a", pool: "classic", matchGroup: "num_minutes", angle: "neg", text: "How many minutes does it take you to get ready to go out?" },
  { id: "builtin-05-b", pool: "classic", matchGroup: "num_minutes", angle: "weird", text: "How many minutes do you spend in the shower?" },
  { id: "builtin-12-a", pool: "classic", matchGroup: "num_minutes", angle: "neg", text: "How many minutes is your usual commute?" },
  { id: "builtin-12-b", pool: "classic", matchGroup: "num_minutes", angle: "weird", text: "How many minutes would you wait in line for your favourite food?" },
  { id: "builtin-21-a", pool: "classic", matchGroup: "num_minutes", angle: "pos", text: "How many minutes do you walk on a typical day?" },

  { id: "builtin-09-a", pool: "classic", matchGroup: "num_minutes", angle: "pos", text: "How many seconds can you hold a plank?" },
  { id: "builtin-09-b", pool: "classic", matchGroup: "num_minutes", angle: "neg", text: "How many seconds can you hold your breath?" },
  { id: "classic-balance", pool: "classic", matchGroup: "num_minutes", angle: "weird", text: "How many seconds can you balance on one foot?" },
];
