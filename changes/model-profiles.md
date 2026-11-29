---
section: added
---

- **Model profiles and capabilities.** Settings › Models lists every model of your CLI sign-ins and connections with what it can do: code agent, reasoning, chat, Indian languages, speech, image, video, utility. A CLI's own models, and connection models that passed the tool-call check, can run agents; a profile and your own toggles give or take away the rest. A profile is a YAML file in the data folder's `profiles` folder that says which models may be used for each capability; the built-in one allows everything, as before. A profile with an error allows nothing and says why. Profiles don't restrict anything yet; that comes next.
