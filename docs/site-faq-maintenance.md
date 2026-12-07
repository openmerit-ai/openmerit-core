# Website claims maintenance

The homepage (`site/index.html`) has no FAQ block. When a change alters user-visible product behavior, check the homepage, the buyer-question pages and the memo explainers (`site/what-is-optimum-inference/`, `site/cost-per-finished-job/`, `site/choose-a-model-for-each-step/`, `site/optimum-inference-for-all/`) for claims about that behavior, and correct any that the change makes false in the same pull request. The explainers restate the memo and the README; they should not grow past either. Claims to keep accurate:

- the number of models in the catalogue (`openmerit-core/data/catalogue.json`);
- what OpenMerit does and does not do (it picks models; it does not route live traffic, sell tokens or provide a fallback);
- how to run it: free on your own machine, or hosted at openmerit.ai;
- which coding agents and subscriptions power OpenMerit Harness.

Describe released behavior only. A claim about an unreleased change waits for its release. Earlier per-change review notes are in this file's Git history.
