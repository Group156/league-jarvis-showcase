//! Allowlisted Live Client normalization. Raw aliases live only in session memory.
//! Unlike the TypeScript reference, failed frames roll back all identity changes.
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_IDENTITIES: u64 = 32;
const MAX_ALIASES: usize = 256;
const EVENTS: &[&str] = &[
    "GameStart",
    "MinionSpawn",
    "ChampionKill",
    "TurretKilled",
    "InhibKilled",
    "DragonKill",
    "BaronKill",
    "RiftHeraldKill",
    "Multikill",
    "Ace",
];
const DRAGONS: &[&str] = &[
    "Air", "Chemtech", "Cloud", "Earth", "Elder", "Fire", "Hextech", "Infernal", "Mountain",
    "Ocean", "Water",
];

pub struct CaptureContext {
    pub session_id: String,
    pub sequence: u64,
    pub captured_at_ms: u64,
    pub patch: Option<String>,
}

#[derive(Default, Clone)]
pub struct IdentityContext {
    aliases: HashMap<String, String>,
    ambiguous: HashSet<String>,
    next_id: u64,
}

fn object<'a>(value: &'a Value, label: &str) -> Result<&'a Map<String, Value>, String> {
    value.as_object().ok_or_else(|| format!("Invalid {label}"))
}
fn field<'a>(object: &'a Map<String, Value>, key: &str) -> &'a Value {
    object.get(key).unwrap_or(&Value::Null)
}
fn text<'a>(value: &'a Value, label: &str, max: usize) -> Result<&'a str, String> {
    let s = value.as_str().ok_or_else(|| format!("Invalid {label}"))?;
    // JS String.length counts UTF-16 code units, not bytes or Unicode scalars.
    if s.is_empty()
        || s.encode_utf16().count() > max
        || s.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
    {
        return Err(format!("Invalid {label}"));
    }
    Ok(s)
}
fn finite(value: &Value, label: &str, min: f64, max: f64) -> Result<f64, String> {
    let n = value.as_f64().ok_or_else(|| format!("Invalid {label}"))?;
    if !n.is_finite() || n < min || n > max {
        return Err(format!("Invalid {label}"));
    }
    Ok(n)
}
fn integer(value: &Value, label: &str, min: u64, max: u64) -> Result<u64, String> {
    let n = finite(value, label, min as f64, max as f64)?;
    if n.fract() != 0.0 || n > MAX_SAFE_INTEGER as f64 {
        return Err(format!("Invalid {label}"));
    }
    Ok(n as u64)
}
fn aliases(raw: &Map<String, Value>) -> Result<Vec<String>, String> {
    ["riotId", "summonerName"]
        .iter()
        .filter_map(|key| {
            let value = field(raw, key);
            match value.as_str() {
                Some(s) if !s.is_empty() => {
                    Some(text(value, "player identity", 128).map(str::to_owned))
                }
                _ => None,
            }
        })
        .collect()
}
impl IdentityContext {
    fn known(&self, aliases: &[String]) -> HashSet<String> {
        aliases
            .iter()
            .filter(|alias| !self.ambiguous.contains(*alias))
            .filter_map(|alias| self.aliases.get(alias).cloned())
            .collect()
    }
    fn resolve(&mut self, raw: &Map<String, Value>) -> Result<String, String> {
        let aliases = aliases(raw)?;
        let known = self.known(&aliases);
        if known.len() > 1 {
            return Err("Conflicting player identity aliases".into());
        }
        let id = match known.into_iter().next() {
            Some(id) => id,
            None => {
                if self.next_id >= MAX_IDENTITIES {
                    return Err("Identity limit".into());
                }
                let id = format!("p{}", self.next_id);
                self.next_id = self.next_id.checked_add(1).ok_or("Identity limit")?;
                id
            }
        };
        for alias in &aliases {
            if !self.aliases.contains_key(alias)
                && !self.ambiguous.contains(alias)
                && self.aliases.len() + self.ambiguous.len() >= MAX_ALIASES
            {
                return Err("Identity alias limit".into());
            }
            if self
                .aliases
                .get(alias)
                .is_some_and(|previous| previous != &id)
            {
                self.aliases.remove(alias);
                self.ambiguous.insert(alias.clone());
            } else if !self.ambiguous.contains(alias) {
                self.aliases.insert(alias.clone(), id.clone());
            }
        }
        if aliases.iter().any(|alias| self.ambiguous.contains(alias)) {
            return Err("Ambiguous player identity".into());
        }
        Ok(id)
    }
    fn resolve_active(&self, raw: &Map<String, Value>) -> Result<String, String> {
        let known = self.known(&aliases(raw)?);
        if known.len() != 1 {
            return Err("Cannot resolve active player".into());
        }
        Ok(known.into_iter().next().expect("one known identity"))
    }
}

pub fn normalize(
    input: &Value,
    context: &CaptureContext,
    identity: &mut IdentityContext,
) -> Result<Value, String> {
    text(&Value::String(context.session_id.clone()), "sessionId", 100)?;
    if context.sequence > MAX_SAFE_INTEGER || context.captured_at_ms > MAX_SAFE_INTEGER {
        return Err("Invalid capture context".into());
    }
    if let Some(patch) = &context.patch {
        let parts: Vec<_> = patch.split('.').collect();
        if patch.len() > 32
            || !(2..=4).contains(&parts.len())
            || parts
                .iter()
                .any(|p| p.is_empty() || !p.bytes().all(|c| c.is_ascii_digit()))
        {
            return Err("Invalid patch".into());
        }
    }
    let mut staged = identity.clone();
    let result = normalize_frame(input, context, &mut staged)?;
    *identity = staged;
    Ok(result)
}

fn normalize_frame(
    input: &Value,
    context: &CaptureContext,
    identity: &mut IdentityContext,
) -> Result<Value, String> {
    let root = object(input, "Live Client response")?;
    let game = object(field(root, "gameData"), "gameData")?;
    let active = object(field(root, "activePlayer"), "activePlayer")?;
    let stats = object(field(active, "championStats"), "championStats")?;
    let source_players = field(root, "allPlayers")
        .as_array()
        .filter(|v| !v.is_empty() && v.len() <= 10)
        .ok_or("Invalid players")?;
    let mut players = Vec::with_capacity(source_players.len());
    let mut player_ids = HashSet::new();
    for raw in source_players {
        let player = object(raw, "player")?;
        let score = object(field(player, "scores"), "scores")?;
        let id = identity.resolve(player)?;
        if !player_ids.insert(id.clone()) {
            return Err("Ambiguous player identity".into());
        }
        let team = field(player, "team")
            .as_str()
            .filter(|s| *s == "ORDER" || *s == "CHAOS")
            .ok_or("Unsupported team")?;
        let dead = field(player, "isDead")
            .as_bool()
            .ok_or("Invalid life state")?;
        players.push(json!({
            "id": id, "champion": text(field(player, "championName"), "champion", 100)?, "team": team,
            "level": integer(field(player, "level"), "level", 1, 30)?, "isDead": dead,
            "respawnSeconds": finite(field(player, "respawnTimer"), "respawnTimer", 0.0, 600.0)?,
            "kills": integer(field(score, "kills"), "kills", 0, 10000)?,
            "deaths": integer(field(score, "deaths"), "deaths", 0, 10000)?,
            "assists": integer(field(score, "assists"), "assists", 0, 10000)?,
            "cs": integer(field(score, "creepScore"), "creepScore", 0, 100000)?
        }));
    }
    let active_id = identity.resolve_active(active)?;
    if !player_ids.contains(&active_id) {
        return Err("Active player is not in current roster".into());
    }
    let time = finite(field(game, "gameTime"), "gameTime", 0.0, 86400.0)?;
    let event_root = object(field(root, "events"), "events")?;
    let source_events = field(event_root, "Events")
        .as_array()
        .filter(|v| v.len() <= 20000)
        .ok_or("Invalid events")?;
    let mut events = Vec::with_capacity(source_events.len());
    let mut event_ids = HashSet::new();
    for raw in source_events {
        let event = object(raw, "event")?;
        let id = integer(field(event, "EventID"), "event id", 0, MAX_SAFE_INTEGER)?;
        if !event_ids.insert(id) {
            return Err("Duplicate event id".into());
        }
        let raw_name = text(field(event, "EventName"), "event name", 64)?;
        let name = if EVENTS.contains(&raw_name) {
            raw_name
        } else {
            "unknown_event"
        };
        let killer = field(event, "KillerName");
        let actor = if killer.is_null() {
            field(event, "Acer")
        } else {
            killer
        };
        let actor_id = actor.as_str().and_then(|actor| {
            let aliases = json!({ "summonerName": actor, "riotId": actor });
            identity
                .resolve_active(aliases.as_object().expect("object literal"))
                .ok()
        });
        let subject = field(event, "DragonType")
            .as_str()
            .filter(|value| DRAGONS.contains(value));
        events.push(json!({ "id": id, "name": name, "gameTimeSeconds": finite(field(event, "EventTime"), "event time", 0.0, time)?, "actorId": actor_id, "subject": subject }));
    }
    let health = finite(field(stats, "currentHealth"), "health", 0.0, 1e8)?;
    let max_health = finite(field(stats, "maxHealth"), "max health", 1.0, 1e8)?;
    if health > max_health + 1.0 {
        return Err("Inconsistent health".into());
    }
    let fact = |value: f64| json!({ "value": value, "evidence": "observed", "source": "riot-live-client", "observedAtMs": context.captured_at_ms, "confidence": 1 });
    let unknown = || json!({ "value": null, "evidence": "unknown", "source": "unavailable", "observedAtMs": context.captured_at_ms, "confidence": 0 });
    Ok(json!({
        "schemaVersion": 1, "featureVersion": "lcd-v1", "sessionId": context.session_id,
        "sequence": context.sequence, "capturedAtMs": context.captured_at_ms, "patch": context.patch,
        "gameTimeSeconds": time, "perspective": "player", "source": "riot-live-client",
        "activePlayerId": active_id, "players": players, "events": events,
        "health": fact(health), "maxHealth": fact(max_health),
        "currentGold": fact(finite(field(active, "currentGold"), "gold", 0.0, 1e8)?),
        "position": unknown(), "enemyCooldowns": unknown()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn context() -> CaptureContext {
        CaptureContext {
            session_id: "session-1".into(),
            sequence: 0,
            captured_at_ms: 1234,
            patch: Some("26.18".into()),
        }
    }
    fn frame() -> Value {
        json!({
            "gameData": {"gameTime": 100},
            "activePlayer": {"riotId": "PRIVATE#EUW", "summonerName": "PRIVATE", "championStats": {"currentHealth": 500, "maxHealth": 1000}, "currentGold": 350},
            "allPlayers": [
                {"riotId": "PRIVATE#EUW", "summonerName": "PRIVATE", "championName": "Ahri", "team": "ORDER", "level": 5, "isDead": false, "respawnTimer": 0, "scores": {"kills": 1, "deaths": 0, "assists": 2, "creepScore": 30}},
                {"riotId": "SECRET#EUW", "summonerName": "SECRET", "championName": "Annie", "team": "CHAOS", "level": 4, "isDead": false, "respawnTimer": 0, "scores": {"kills": 0, "deaths": 1, "assists": 0, "creepScore": 20}}
            ],
            "events": {"Events": [{"EventID": 0, "EventName": "DragonKill", "EventTime": 90, "KillerName": "PRIVATE", "DragonType": "Fire"}]}
        })
    }
    #[test]
    fn redacts_aliases_and_never_invents_missing_state() {
        let mut raw = frame();
        raw["events"]["Events"].as_array_mut().unwrap().push(json!({"EventID": 1, "EventName": "SECRET", "EventTime": 90, "KillerName": "unobserved", "DragonType": "PRIVATE"}));
        let state = normalize(&raw, &context(), &mut IdentityContext::default()).unwrap();
        let serialized = state.to_string();
        for alias in ["PRIVATE", "SECRET", "unobserved"] {
            assert!(!serialized.contains(alias));
        }
        assert_eq!(state["events"][0]["actorId"], "p0");
        assert_eq!(state["events"][0]["subject"], "Fire");
        assert_eq!(state["events"][1]["name"], "unknown_event");
        assert!(state["events"][1]["subject"].is_null());
        assert!(state["events"][1]["actorId"].is_null());
        for field in ["position", "enemyCooldowns"] {
            assert!(state[field]["value"].is_null());
            assert_eq!(state[field]["evidence"], "unknown");
            assert_eq!(state[field]["confidence"], 0);
        }
    }
    #[test]
    fn rejects_future_and_duplicate_events_without_poisoning_identity() {
        let mut identity = IdentityContext::default();
        let mut raw = frame();
        raw["events"]["Events"][0]["EventTime"] = json!(101);
        assert!(normalize(&raw, &context(), &mut identity).is_err());
        assert_eq!(identity.next_id, 0);
        assert!(identity.aliases.is_empty());
        raw = frame();
        let first = raw["events"]["Events"][0].clone();
        raw["events"]["Events"].as_array_mut().unwrap().push(first);
        assert!(normalize(&raw, &context(), &mut identity).is_err());
        assert_eq!(
            normalize(&frame(), &context(), &mut identity).unwrap()["activePlayerId"],
            "p0"
        );
    }
    #[test]
    fn identities_stay_stable_when_roster_reorders() {
        let mut identity = IdentityContext::default();
        normalize(&frame(), &context(), &mut identity).unwrap();
        let mut raw = frame();
        raw["allPlayers"].as_array_mut().unwrap().reverse();
        let state = normalize(&raw, &context(), &mut identity).unwrap();
        assert_eq!(state["activePlayerId"], "p0");
        assert_eq!(state["players"][0]["id"], "p1");
        assert_eq!(state["players"][1]["id"], "p0");
    }
    #[test]
    fn rejects_duplicate_conflicting_and_malformed_identities() {
        let mut identity = IdentityContext::default();
        normalize(&frame(), &context(), &mut identity).unwrap();
        let baseline = identity.aliases.clone();
        let mut duplicate = frame();
        duplicate["allPlayers"][1] = duplicate["allPlayers"][0].clone();
        assert!(normalize(&duplicate, &context(), &mut identity).is_err());
        let mut conflicting = frame();
        conflicting["allPlayers"][0]["summonerName"] = json!("SECRET");
        assert!(normalize(&conflicting, &context(), &mut identity).is_err());
        for invalid in ["bad\nname".to_string(), "x".repeat(129), "😀".repeat(65)] {
            let mut raw = frame();
            raw["allPlayers"][0]["riotId"] = json!(invalid);
            assert!(normalize(&raw, &context(), &mut identity).is_err());
        }
        assert_eq!(identity.aliases, baseline);
        assert_eq!(identity.next_id, 2);
    }
    #[test]
    fn identity_churn_and_alias_churn_hit_bounded_limits_transactionally() {
        let mut identities = IdentityContext::default();
        for n in 0..16 {
            let mut raw = frame();
            for player in 0..2 {
                raw["allPlayers"][player]["riotId"] = json!(format!("riot-{n}-{player}"));
                raw["allPlayers"][player]["summonerName"] = json!(format!("summoner-{n}-{player}"));
            }
            raw["activePlayer"]["riotId"] = raw["allPlayers"][0]["riotId"].clone();
            raw["activePlayer"]["summonerName"] = raw["allPlayers"][0]["summonerName"].clone();
            normalize(&raw, &context(), &mut identities).unwrap();
        }
        assert_eq!(identities.next_id, 32);
        let snapshot = identities.aliases.clone();
        assert!(normalize(&frame(), &context(), &mut identities).is_err());
        assert_eq!(identities.aliases, snapshot);
        assert_eq!(identities.next_id, 32);

        let mut identities = IdentityContext::default();
        normalize(&frame(), &context(), &mut identities).unwrap();
        // Keep stable Riot aliases while changing summoner aliases: no new IDs.
        for n in 0..126 {
            let mut raw = frame();
            for player in 0..2 {
                raw["allPlayers"][player]["summonerName"] = json!(format!("alias-{n}-{player}"));
            }
            normalize(&raw, &context(), &mut identities).unwrap();
        }
        assert_eq!(identities.aliases.len(), 256);
        assert_eq!(identities.next_id, 2);
        let snapshot = identities.aliases.clone();
        let mut raw = frame();
        raw["allPlayers"][0]["summonerName"] = json!("one-alias-too-many");
        assert!(normalize(&raw, &context(), &mut identities).is_err());
        assert_eq!(identities.aliases, snapshot);
    }
    #[test]
    fn rejects_invalid_context_and_numeric_bounds() {
        let mut context = context();
        context.sequence = MAX_SAFE_INTEGER + 1;
        assert!(normalize(&frame(), &context, &mut IdentityContext::default()).is_err());
        context.sequence = 0;
        context.captured_at_ms = MAX_SAFE_INTEGER + 1;
        assert!(normalize(&frame(), &context, &mut IdentityContext::default()).is_err());
        context.captured_at_ms = 0;
        for patch in ["26", "26.1.2.3.4", "26.x", "26.1\n", "２６.１", "26..1"] {
            context.patch = Some(patch.into());
            assert!(normalize(&frame(), &context, &mut IdentityContext::default()).is_err());
        }
        context.patch = None;
        context.session_id = "bad\0session".into();
        assert!(normalize(&frame(), &context, &mut IdentityContext::default()).is_err());
        context.session_id = "valid".into();
        for (pointer, value) in [
            ("/allPlayers/0/level", json!(0)),
            ("/allPlayers/0/level", json!(2.5)),
            ("/allPlayers/0/respawnTimer", json!(601)),
            ("/gameData/gameTime", json!(86401)),
            ("/activePlayer/championStats/currentHealth", json!(1002)),
            ("/activePlayer/currentGold", json!("123")),
            ("/events/Events/0/EventID", json!(MAX_SAFE_INTEGER + 1)),
        ] {
            let mut raw = frame();
            *raw.pointer_mut(pointer).unwrap() = value;
            assert!(
                normalize(&raw, &context, &mut IdentityContext::default()).is_err(),
                "{pointer}"
            );
        }
        let mut raw = frame();
        raw["allPlayers"] = json!([]);
        assert!(normalize(&raw, &context, &mut IdentityContext::default()).is_err());
        raw["allPlayers"] = json!(vec![frame()["allPlayers"][0].clone(); 11]);
        assert!(normalize(&raw, &context, &mut IdentityContext::default()).is_err());
        raw = frame();
        raw["events"]["Events"] = json!(vec![Value::Null; 20001]);
        assert!(normalize(&raw, &context, &mut IdentityContext::default()).is_err());
    }
}
