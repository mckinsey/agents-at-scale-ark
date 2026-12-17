import contextvars
import functools
import logging
import os
from typing import Optional

from a2a.types import AgentCapabilities, AgentCard, AgentInterface, AgentSkill
from a2a.utils.constants import TransportProtocol
from ark_sdk.client import V1_ALPHA1
from ....core.k8s_clients import with_ark_client
from ark_sdk.impersonation import ImpersonationConfig
from ark_sdk.k8s import get_namespace

logger = logging.getLogger(__name__)

@functools.lru_cache(maxsize=1)
def _get_agent_card_url_components():
    # Use PORT env var (8000 for ark-api) as default, or ARK_A2A_AGENT_CARD_PORT if set
    port = os.getenv('ARK_A2A_AGENT_CARD_PORT', os.getenv('PORT', '8000'))
    host = os.getenv('ARK_A2A_AGENT_CARD_HOST', 'localhost')
    scheme = os.getenv('ARK_A2A_AGENT_CARD_PROTOCOL', 'http')
    path = os.getenv('ARK_A2A_AGENT_CARD_PATH', '')
    logger.info(f"Agent cards will advertise URL: {scheme}://{host}:{port}{path}")
    return scheme, host, port, path

def _agent_suffix(agent_name):
    return f"/a2a/agent/{agent_name}/"

def get_external(agent_name):
    scheme, host, port, path = _get_agent_card_url_components()
    return f"{scheme}://{host}:{port}{path}{_agent_suffix(agent_name)}"

# External base URL (scheme://host{prefix}) derived from the incoming request's
# X-Forwarded-* headers and published by the A2A ProxyApp. Empty when the
# request carries no forwarding prefix, in which case the static
# ARK_A2A_AGENT_CARD_* env values are used instead.
forwarded_base_ctx: contextvars.ContextVar[str] = contextvars.ContextVar(
    "a2a_forwarded_base", default=""
)

def external_forwarded_base_from_headers(headers):
    """Base URL (scheme://host{prefix}) for the FORWARDED-PREFIX case only.

    This is not a general "what is my base URL" helper: it returns a non-empty
    value only when the request carries X-Forwarded-Prefix, which is the signal
    that an external gateway is path-routing this deployment (mirrors the OpenAPI
    server-URL logic). It returns "" in every other case — meaning "no external
    prefix, fall back to the static ARK_A2A_AGENT_CARD_* env / a relative link" —
    which callers compose directly (see list_agents), so "" is deliberate rather
    than None.
    """
    prefix = headers.get("x-forwarded-prefix", "")
    if not prefix:
        return ""
    proto = headers.get("x-forwarded-proto", "http")
    host = headers.get("x-forwarded-host") or headers.get("host", "localhost")
    return f"{proto}://{host}{prefix}"

async def apply_forwarded_url(card: AgentCard) -> AgentCard:
    """Card modifier: advertise a URL built from the request's forwarding prefix
    when present, so path-based multi-tenant deployments serve a card whose URL
    carries the tenant prefix.

    Returns a copy, never mutating the input. The DynamicManager is a single
    shared instance whose cached AgentCard objects are reused for every request;
    the prefix, by contrast, is request-scoped (from X-Forwarded-Prefix), so
    concurrent requests for the same agent can carry different prefixes. Mutating
    the shared card in place would race across those requests.
    """
    forwarded_base = forwarded_base_ctx.get()
    if not forwarded_base or not card.supported_interfaces:
        return card
    updated = AgentCard()
    updated.CopyFrom(card)
    updated.supported_interfaces[0].url = f"{forwarded_base}{_agent_suffix(card.name)}"
    return updated

def ark_to_agent_card(ark_agent) -> AgentCard:
    metadata = ark_agent.metadata
    annotations = metadata.get('annotations', {})
    skills = annotations.get('a2a.mckinsey.com/skill', [])
    spec = ark_agent.spec
    
    # Create capabilities object
    capabilities = AgentCapabilities(streaming=True, push_notifications=False)
    
    # Create skills from capabilities list or annotations
    skills_list = []
    skills_data = annotations.get('a2a.mckinsey.com/skills', [])

    for idx, skill_dict in enumerate(skills_data):
        if isinstance(skill_dict, dict):
            skill_dict['id'] = skill_dict.get('id') or f"{metadata['name']}-skill-{idx}"
            skill = AgentSkill(**skill_dict)
            skills_list.append(skill)
        else:
            logger.warning(f"Unable to recover skill from annotation: {skill_dict}")
    
    # If no skills, create a default one
    if not skills:
        skills_list.append(
            AgentSkill(
                id=f"{metadata['name']}-default-skill",
                name="General",
                description="General agent capabilities",
                tags=["general"],
            )
        )
    
    return AgentCard(
        name=metadata["name"],
        description=spec.description or "No description",
        capabilities=capabilities,
        skills=skills_list,
        supported_interfaces=[
            AgentInterface(
                url=get_external(metadata['name']),
                protocol_binding=TransportProtocol.JSONRPC,
            ),
        ],
        version="1.0.0",
        default_input_modes=["text"],
        default_output_modes=["text"],
    )


class AgentRegistry:
    def __init__(self, namespace: str, impersonation: Optional[ImpersonationConfig] = None):
        self._namespace = namespace
        self._impersonation = impersonation

    async def get_agent(self, name: str) -> AgentCard | None:
        async with with_ark_client(self._namespace, V1_ALPHA1, impersonation=self._impersonation) as ark_client:
            agent = await ark_client.agents.a_get(name)
            return ark_to_agent_card(agent)

    async def list_agents(self) -> list[AgentCard]:
        async with with_ark_client(self._namespace, V1_ALPHA1, impersonation=self._impersonation) as ark_client:
            agents = await ark_client.agents.a_list()
            return [ark_to_agent_card(a) for a in agents]

    async def find_agents_by_capability(self, capability: str) -> list[AgentCard]:
        agents = await self.list_agents()
        return [agent for agent in agents if any(capability in skill.name for skill in agent.skills)]

@functools.lru_cache(maxsize=1)
def get_registry():
    return AgentRegistry(get_namespace())
