"use client";

import React, { useMemo, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  AreaChart,
  Area,
  Legend,
} from "recharts";

// ---------------------------------------------
// Types
// ---------------------------------------------

type RiskProfile = "conservative" | "balanced" | "aggressive";

type Goal = {
  id: string;
  name: string;
  amountToday: number; // KZT in today's money
  months: number; // target in months from now
  priority: number; // 1..5
  monthlyContribution: number; // assigned in optimization / manual split
};

type Params = {
  monthlyBudget: number; // total monthly that user can save
  inflationAnnual: number; // e.g., 0.08 -> 8%
  risk: RiskProfile;
  scenarios: number; // e.g., 2000
  startBalance: number; // current savings
};

// ---------------------------------------------
// Utilities
// ---------------------------------------------

function clamp(n: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, n));
}

// Box–Muller to sample standard normal
function randn() {
  let u = 0,
    v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

function getReturnParams(risk: RiskProfile) {
  // Monthly mean/vol for simple portfolio assumption (illustrative only)
  // Roughly corresponds to annualized ~4%/8%/12% means and vol ~5%/10%/15%
  if (risk === "conservative") return { mean: 0.0033, vol: 0.015 };
  if (risk === "balanced") return { mean: 0.005, vol: 0.025 };
  return { mean: 0.008, vol: 0.035 };
}

function futureIndexedAmount(amountToday: number, months: number, inflationAnnual: number) {
  const monthlyInfl = Math.pow(1 + inflationAnnual, 1 / 12) - 1;
  return amountToday * Math.pow(1 + monthlyInfl, months);
}

// ---------------------------------------------
// Core Monte Carlo + Probability + Simple Optimization
// ---------------------------------------------

function simulateGoal(
  goal: Goal,
  params: Params,
  scenariosOverride?: number
) {
  const { mean, vol } = getReturnParams(params.risk);
  const scen = scenariosOverride ?? params.scenarios;
  const monthlyInfl = Math.pow(1 + params.inflationAnnual, 1 / 12) - 1;

  let success = 0;
  let samplesAtTarget: number[] = [];

  for (let s = 0; s < scen; s++) {
    let balance = params.startBalance / Math.max(1, (params as any)._goalsCount) || 0; // naive split of starting balance per goal
    const contrib = goal.monthlyContribution;
    for (let m = 0; m < goal.months; m++) {
      // stochastic return for the month (lognormal-ish simple model)
      const r = mean + vol * randn();
      balance = balance * (1 + r) + contrib;
    }
    const needed = goal.amountToday * Math.pow(1 + monthlyInfl, goal.months);
    samplesAtTarget.push(balance);
    if (balance >= needed) success++;
  }

  const prob = success / scen;
  // percentiles for charting
  samplesAtTarget.sort((a, b) => a - b);
  const pct = (p: number) => samplesAtTarget[Math.floor(clamp(p * (samplesAtTarget.length - 1), 0, samplesAtTarget.length - 1))];
  return {
    successProb: prob,
    p10: pct(0.10),
    p50: pct(0.50),
    p90: pct(0.90),
    neededAtTarget: futureIndexedAmount(goal.amountToday, goal.months, params.inflationAnnual),
  };
}

function runSimulation(goals: Goal[], params: Params) {
  // annotate goals count for naive split of starting balance
  (params as any)._goalsCount = goals.length;
  const results = goals.map((g) => ({ goalId: g.id, ...simulateGoal(g, params) }));
  return results;
}

function optimizeMonthlyContributions(
  goals: Goal[],
  params: Params,
  step = 5000,
  passes = 200,
  quickScenarios = 400
) {
  // Greedy hill-climb: allocate budget in steps to maximize sum of (priority * prob)
  const alloc = goals.map((g) => ({ id: g.id, c: 0 }));
  const total = params.monthlyBudget;

  for (let p = 0; p < passes; p++) {
    if (alloc.reduce((a, b) => a + b.c, 0) >= total) break;

    let bestGain = -Infinity;
    let bestIdx = 0;

    for (let i = 0; i < goals.length; i++) {
      const trial = goals.map((g, idx) => ({ ...g, monthlyContribution: alloc[idx].c + (i === idx ? step : 0) }));
      const res = runSimulation(
        trial,
        { ...params, scenarios: quickScenarios }
      );
      const score = res.reduce((sum, r) => {
        const pr = goals.find((g) => g.id === r.goalId)?.priority ?? 1;
        return sum + pr * r.successProb;
      }, 0);
      const base = runSimulation(
        goals.map((g, idx) => ({ ...g, monthlyContribution: alloc[idx].c })),
        { ...params, scenarios: quickScenarios }
      ).reduce((sum, r) => {
        const pr = goals.find((g) => g.id === r.goalId)?.priority ?? 1;
        return sum + pr * r.successProb;
      }, 0);
      const gain = score - base;
      if (gain > bestGain) {
        bestGain = gain;
        bestIdx = i;
      }
    }

    // assign step to the best index respecting budget
    const used = alloc.reduce((a, b) => a + b.c, 0);
    if (used + step <= total) alloc[bestIdx].c += step;
    else alloc[bestIdx].c += Math.max(0, total - used);
  }

  // Return new goals with allocations
  return goals.map((g, i) => ({ ...g, monthlyContribution: alloc[i].c }));
}

// ---------------------------------------------
// UI Components
// ---------------------------------------------

const TabBtn: React.FC<{ active: boolean; onClick: () => void; children: React.ReactNode }>
  = ({ active, onClick, children }) => (
    <button
      onClick={onClick}
      className={`px-4 py-2 rounded-2xl border transition shadow-sm text-sm md:text-base ${
        active
          ? "bg-green-600 text-white border-green-700"
          : "bg-white/70 backdrop-blur border-gray-200 hover:bg-green-50"
      }`}
    >
      {children}
    </button>
  );

// Currency formatter (KZT)
const fKZT = (n: number) =>
  new Intl.NumberFormat("kk-KZ", { style: "currency", currency: "KZT", maximumFractionDigits: 0 }).format(
    isFinite(n) ? Math.round(n) : 0
  );

const defaultGoals: Goal[] = [
  { id: "g1", name: "Пәтер", amountToday: 20000000, months: 60, priority: 5, monthlyContribution: 0 },
  { id: "g2", name: "Білім", amountToday: 3000000, months: 36, priority: 3, monthlyContribution: 0 },
  { id: "g3", name: "Зейнет", amountToday: 15000000, months: 240, priority: 4, monthlyContribution: 0 },
];

const defaultParams: Params = {
  monthlyBudget: 200000,
  inflationAnnual: 0.10,
  risk: "balanced",
  scenarios: 1500,
  startBalance: 0,
};

const sections = ["Параметрлер", "Мақсаттар", "Нәтижелер", "Оңтайландыру"] as const;

type Section = typeof sections[number];

export default function FinancialPlannerApp() {
  const [tab, setTab] = useState<Section>("Параметрлер");
  const [params, setParams] = useState<Params>(defaultParams);
  const [goals, setGoals] = useState<Goal[]>(defaultGoals);

  const simResults = useMemo(() => runSimulation(goals, params), [goals, params]);

  const pData = useMemo(() => {
    // Build chart dataset showing needed vs median outcome per goal
    return simResults.map((r) => {
      const g = goals.find((gg) => gg.id === r.goalId)!;
      return {
        name: g.name,
        "Қажет (индекстелген)": r.neededAtTarget,
        "Медиана (p50)": r.p50,
        "p10": r.p10,
        "p90": r.p90,
      };
    });
  }, [simResults, goals]);

  const totalAlloc = goals.reduce((s, g) => s + g.monthlyContribution, 0);
  const remaining = params.monthlyBudget - totalAlloc;

  return (
    <div className="min-h-screen w-full bg-gradient-to-b from-white to-green-50 text-gray-800">
      <div className="max-w-6xl mx-auto px-4 py-8">
        <motion.h1
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          className="text-2xl md:text-4xl font-bold mb-2"
        >
          Жеке қаржылық жоспар • Практикалық веб-қосымша
        </motion.h1>
        <p className="text-sm md:text-base text-gray-600 mb-6">
          Монте‑Карло • Инфляцияны ескеру • Ықтималдық бағалау • Жарнаны оңтайландыру
        </p>

        <div className="flex gap-2 mb-6 flex-wrap">
          {sections.map((s) => (
            <TabBtn key={s} active={tab === s} onClick={() => setTab(s)}>{s}</TabBtn>
          ))}
        </div>

        <AnimatePresence mode="wait">
          {tab === "Параметрлер" && (
            <motion.div
              key="params"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className="bg-white/80 backdrop-blur rounded-2xl p-4 md:p-6 shadow"
            >
              <div className="grid md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1">Айлық бюджет (₸)</label>
                  <input
                    type="number"
                    className="w-full border rounded-xl px-3 py-2"
                    value={params.monthlyBudget}
                    onChange={(e) => setParams({ ...params, monthlyBudget: Number(e.target.value) })}
                    min={0}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">Жинақталған сома (бастапқы баланс)</label>
                  <input
                    type="number"
                    className="w-full border rounded-xl px-3 py-2"
                    value={params.startBalance}
                    onChange={(e) => setParams({ ...params, startBalance: Number(e.target.value) })}
                    min={0}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">Инфляция (жылдық, %)</label>
                  <input
                    type="number"
                    className="w-full border rounded-xl px-3 py-2"
                    value={params.inflationAnnual * 100}
                    onChange={(e) => setParams({ ...params, inflationAnnual: Number(e.target.value) / 100 })}
                    min={0}
                    step={0.1}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">Тәуекел профилі</label>
                  <select
                    className="w-full border rounded-xl px-3 py-2"
                    value={params.risk}
                    onChange={(e) => setParams({ ...params, risk: e.target.value as RiskProfile })}
                  >
                    <option value="conservative">Консервативті</option>
                    <option value="balanced">Теңгерімді</option>
                    <option value="aggressive">Агрессивті</option>
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">Сценарий саны (симуляция)</label>
                  <input
                    type="number"
                    className="w-full border rounded-xl px-3 py-2"
                    value={params.scenarios}
                    onChange={(e) => setParams({ ...params, scenarios: clamp(Number(e.target.value), 100, 10000) })}
                    min={100}
                    max={10000}
                  />
                </div>
              </div>
            </motion.div>
          )}

          {tab === "Мақсаттар" && (
            <motion.div
              key="goals"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className="bg-white/80 backdrop-blur rounded-2xl p-4 md:p-6 shadow"
            >
              <div className="space-y-4">
                {goals.map((g, idx) => (
                  <div key={g.id} className="grid md:grid-cols-6 gap-3 items-end border rounded-2xl p-3">
                    <div className="md:col-span-2">
                      <label className="block text-sm font-medium mb-1">Атауы</label>
                      <input
                        className="w-full border rounded-xl px-3 py-2"
                        value={g.name}
                        onChange={(e) => setGoals(goals.map((gg, i) => i === idx ? { ...gg, name: e.target.value } : gg))}
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium mb-1">Сомасы (бүгінгі бағамен, ₸)</label>
                      <input
                        type="number"
                        className="w-full border rounded-xl px-3 py-2"
                        value={g.amountToday}
                        onChange={(e) => setGoals(goals.map((gg, i) => i === idx ? { ...gg, amountToday: Number(e.target.value) } : gg))}
                        min={0}
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium mb-1">Мерзімі (ай)</label>
                      <input
                        type="number"
                        className="w-full border rounded-xl px-3 py-2"
                        value={g.months}
                        onChange={(e) => setGoals(goals.map((gg, i) => i === idx ? { ...gg, months: Number(e.target.value) } : gg))}
                        min={1}
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium mb-1">Басымдық (1–5)</label>
                      <input
                        type="number"
                        className="w-full border rounded-xl px-3 py-2"
                        value={g.priority}
                        onChange={(e) => setGoals(goals.map((gg, i) => i === idx ? { ...gg, priority: clamp(Number(e.target.value), 1, 5) } : gg))}
                        min={1}
                        max={5}
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium mb-1">Айлық жарна (₸)</label>
                      <input
                        type="number"
                        className="w-full border rounded-xl px-3 py-2"
                        value={g.monthlyContribution}
                        onChange={(e) => setGoals(goals.map((gg, i) => i === idx ? { ...gg, monthlyContribution: Number(e.target.value) } : gg))}
                        min={0}
                      />
                    </div>
                    <div className="flex gap-2">
                      <button
                        className="px-3 py-2 rounded-xl border bg-white hover:bg-green-50"
                        onClick={() => setGoals(goals.filter((_, i) => i !== idx))}
                      >
                        Өшіру
                      </button>
                    </div>
                  </div>
                ))}

                <div className="flex gap-2">
                  <button
                    className="px-4 py-2 rounded-2xl bg-green-600 text-white shadow hover:bg-green-700"
                    onClick={() =>
                      setGoals([
                        ...goals,
                        {
                          id: Math.random().toString(36).slice(2),
                          name: "Жаңа мақсат",
                          amountToday: 1000000,
                          months: 24,
                          priority: 3,
                          monthlyContribution: 0,
                        },
                      ])
                    }
                  >
                    + Мақсат қосу
                  </button>
                  <div className="ml-auto text-sm text-gray-600 flex items-center gap-3">
                    <span>Бюджет: {fKZT(params.monthlyBudget)}</span>
                    <span>Бөлінген: {fKZT(totalAlloc)}</span>
                    <span>Қалды: {fKZT(remaining)}</span>
                  </div>
                </div>
              </div>
            </motion.div>
          )}

          {tab === "Нәтижелер" && (
            <motion.div
              key="results"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className="bg-white/80 backdrop-blur rounded-2xl p-4 md:p-6 shadow"
            >
              <div className="grid md:grid-cols-2 gap-6">
                <div>
                  <h3 className="font-semibold mb-2">Ықтималдықтар (мақсатқа жету)</h3>
                  <ul className="space-y-2">
                    {simResults.map((r) => {
                      const g = goals.find((gg) => gg.id === r.goalId)!;
                      return (
                        <li key={r.goalId} className="flex items-center justify-between border rounded-xl p-3">
                          <div>
                            <div className="font-medium">{g.name}</div>
                            <div className="text-xs text-gray-500">Қажет: {fKZT(r.neededAtTarget)} • Айлық жарна: {fKZT(g.monthlyContribution)}</div>
                          </div>
                          <div className="text-right">
                            <div className="text-lg font-semibold">{Math.round(r.successProb * 100)}%</div>
                            <div className="text-xs text-gray-500">p10 {fKZT(r.p10)} • p50 {fKZT(r.p50)} • p90 {fKZT(r.p90)}</div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
                <div>
                  <h3 className="font-semibold mb-2">Медиана vs Қажет (индекстелген)</h3>
                  <div className="h-64 md:h-80">
                    <ResponsiveContainer width="100%" height="100%">
                      <AreaChart data={pData} margin={{ left: 8, right: 8, top: 8, bottom: 8 }}>
                        <XAxis dataKey="name" />
                        <YAxis tickFormatter={(v) => `${Math.round(v / 1_000_000)}млн`} />
                        <Tooltip formatter={(v: any) => fKZT(Number(v))} />
                        <Legend />
                        <Area dataKey="Қажет (индекстелген)" type="monotone" fillOpacity={0.15} strokeWidth={2} />
                        <Area dataKey="Медиана (p50)" type="monotone" fillOpacity={0.15} strokeWidth={2} />
                      </AreaChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              </div>
            </motion.div>
          )}

          {tab === "Оңтайландыру" && (
            <motion.div
              key="opt"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className="bg-white/80 backdrop-blur rounded-2xl p-4 md:p-6 shadow"
            >
              <div className="flex flex-col gap-4">
                <p className="text-sm text-gray-600">
                  Авто-оңтайландыру айлық бюджетіңізді мақсаттар арасында қадам-қадаммен бөледі және жиынтық (басымдықпен өлшенген) жетістік ықтималдығын арттыруға тырысады.
                </p>
                <div className="flex gap-2 flex-wrap">
                  <button
                    className="px-4 py-2 rounded-2xl bg-green-600 text-white shadow hover:bg-green-700"
                    onClick={() => {
                      const newGoals = optimizeMonthlyContributions(
                        goals.map((g) => ({ ...g, monthlyContribution: 0 })),
                        params
                      );
                      setGoals(newGoals);
                      setTab("Нәтижелер");
                    }}
                  >
                    Авто-оңтайландыруды іске қосу
                  </button>
                  <button
                    className="px-4 py-2 rounded-2xl bg-white border hover:bg-green-50"
                    onClick={() => setGoals(goals.map((g) => ({ ...g, monthlyContribution: 0 })))}
                  >
                    Жарналарды нөлге түсіру
                  </button>
                </div>

                <div className="overflow-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left border-b">
                        <th className="py-2 pr-2">Мақсат</th>
                        <th className="py-2 pr-2">Айлық жарна</th>
                        <th className="py-2 pr-2">Басымдық</th>
                        <th className="py-2 pr-2">Ықтималдық</th>
                      </tr>
                    </thead>
                    <tbody>
                      {simResults.map((r) => {
                        const g = goals.find((gg) => gg.id === r.goalId)!;
                        return (
                          <tr key={r.goalId} className="border-b last:border-0">
                            <td className="py-2 pr-2">{g.name}</td>
                            <td className="py-2 pr-2">{fKZT(g.monthlyContribution)}</td>
                            <td className="py-2 pr-2">{g.priority}</td>
                            <td className="py-2 pr-2">{Math.round(r.successProb * 100)}%</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="text-sm text-gray-600">
                  <strong>Ескерту:</strong> Бұл оқу-мақсаттағы модель. Нақты қаржылық кеңес бермейді.
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="mt-6 text-xs text-gray-500">
          v1.0 • Tailwind • Framer Motion • Recharts • TypeScript
        </div>
      </div>
    </div>
  );
}