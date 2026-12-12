// The recipes the playground runs: the hello workflow and the eight Simple recipes with no external system
// (flowd-v1 docs/examples/recipe-*.md). Their workflow files are v1's own (playground/recipes, vendored with their
// sha256); each recipe here says which file to start, the inputs its page uses, the outcome its page documents, and
// the buttons its page's interactions need.

export const FILES = ['hello.json', 'recipe-echo.json', 'recipe-greet.json', 'recipe-parallel.json', 'recipe-order.json',
  'recipe-payment.json', 'recipe-approval.json', 'recipe-photos.json', 'recipe-photo.json', 'recipe-placement.json',
  'recipe-limits.json'];

export const RECIPES = [
  {
    id: 'hello', title: 'Hello', file: 'hello.json', workflow: 'hello', page: 'quickstart',
    summary: 'A worker greets someone, then the server echoes the greeting back.',
    inputs: { name: 'Ada' }, outcome: 'COMPLETED',
  },
  {
    id: 'one-step', title: 'One step', file: 'recipe-greet.json', workflow: 'recipe-greet', page: 'recipe-one-step',
    summary: 'One step: a built-in step the server runs (recipe-echo), or one a worker runs (recipe-greet).',
    inputs: { name: 'Ada' }, outcome: 'COMPLETED',
    variants: [{ label: 'Run recipe-echo (a built-in step)', workflow: 'recipe-echo', file: 'recipe-echo.json', inputs: {}, outcome: 'COMPLETED' }],
  },
  {
    id: 'parallel', title: 'Steps in parallel', file: 'recipe-parallel.json', workflow: 'recipe-parallel', page: 'recipe-parallel',
    summary: 'A diamond: one step, two side by side, then one that waits for both. Each step starts when its own dependencies complete.',
    inputs: {}, outcome: 'COMPLETED',
  },
  {
    id: 'passing-data', title: 'Passing data', file: 'recipe-order.json', workflow: 'recipe-order', page: 'recipe-passing-data',
    summary: "The run's inputs go into a step; that step's result goes into the next, through templates.",
    inputs: { order: 'A-1001', item: 'mug', quantity: '3', express: 'true' }, outcome: 'COMPLETED',
    variants: [{ label: 'Try an input the workflow refuses (order=1001)', inputs: { order: '1001', item: 'mug' }, outcome: 'REFUSED' }],
  },
  {
    id: 'failures', title: 'When a step fails', file: 'recipe-payment.json', workflow: 'recipe-payment', page: 'recipe-failures',
    summary: 'Retries for a step that fails now and then, a permanent failure that is not retried, and a step that must not run twice.',
    inputs: { card: '4000000000000077', amountMinor: '2500', failures: '2' }, outcome: 'COMPLETED',
    variants: [
      { label: 'A declined card (a permanent failure)', inputs: { card: '4000000000000002', amountMinor: '2500' }, outcome: 'FAILED' },
      { label: 'The rate service stays down (5 failures, 4 attempts)', inputs: { card: '4000000000000077', amountMinor: '2500', failures: '5' }, outcome: 'FAILED' },
    ],
    actions: ['crash', 'retry'],
  },
  {
    id: 'approval', title: 'Waiting for a person', file: 'recipe-approval.json', workflow: 'recipe-approval', page: 'recipe-approval',
    summary: 'A step waits, for up to an hour, until a person sends the signal approve; or the run is cancelled.',
    inputs: { release: '2.4.0' }, outcome: 'COMPLETED', actions: ['approve', 'cancel'],
  },
  {
    id: 'each-item', title: 'One child run per item', file: 'recipe-photos.json', workflow: 'recipe-photos', page: 'recipe-each-item',
    summary: 'One child run of recipe-photo for each photo, two at a time; a failed child does not stop the others (continue).',
    inputs: {}, outcome: 'COMPLETED',
  },
  {
    id: 'right-worker', title: 'The right worker', file: 'recipe-placement.json', workflow: 'recipe-placement', page: 'recipe-right-worker',
    summary: 'A step that requires 4 GB waits until a worker with 8 GB (recipes-big) polls; recipes-1 has only 1 GB.',
    inputs: {}, outcome: 'COMPLETED', actions: ['big'],
  },
  {
    id: 'limits', title: 'Deadlines and budgets', file: 'recipe-limits.json', workflow: 'recipe-limits', page: 'recipe-limits',
    summary: 'A run with a deadline and a token budget, and a step with a time limit.',
    inputs: {}, outcome: 'COMPLETED',
    variants: [
      { label: 'Over the token budget (8 calls)', inputs: { calls: '8' }, outcome: 'CANCELLED' },
      { label: 'Past a time limit (publish sleeps 10 s, its limit is 5 s)', inputs: { publishSeconds: '10' }, outcome: 'FAILED' },
    ],
    actions: ['crash'],
  },
];

/** The Python function of a step type in the recipes' (or hello's) worker.py, as the file has it. */
export function pythonOf(source, type) {
  const name = type.split('.').pop().replace(/-/g, '_');
  const at = source.search(new RegExp(`^@app\\.activity\\(.*\\n(async )?def ${name}\\(`, 'm'));
  if (at < 0) return null;
  const rest = source.slice(at);
  const end = rest.slice(1).search(/\n(\n\n|# -{5,}|class |@app|if __name__)/);
  return (end < 0 ? rest : rest.slice(0, end + 1)).trimEnd();
}
