"""ONE-TIME SETUP — create the agent + environment from the YAML files via the SDK.

Reads reviewer.agent.yaml and reviewer.environment.yaml (the version-controlled source of
truth) and creates both resources. Prints the IDs to store as AGENT_ID / ENVIRONMENT_ID.

Run once:
    pip install anthropic pyyaml
    # auth: set ANTHROPIC_API_KEY, or ANTHROPIC_AUTH_TOKEN from `ant auth`
    python create_resources.py
"""
import os
import pathlib

import yaml
import anthropic

HERE = pathlib.Path(__file__).parent

agent_cfg = yaml.safe_load((HERE / "reviewer.agent.yaml").read_text(encoding="utf-8"))
env_cfg = yaml.safe_load((HERE / "reviewer.environment.yaml").read_text(encoding="utf-8"))

client = anthropic.Anthropic()  # ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN from env

agent = client.beta.agents.create(**agent_cfg)          # name, model, system, tools
env = client.beta.environments.create(**env_cfg)        # name, config

print(f"AGENT_ID={agent.id}")
print(f"AGENT_VERSION={agent.version}")
print(f"ENVIRONMENT_ID={env.id}")
