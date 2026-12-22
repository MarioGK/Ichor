using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using Noe.Contracts.Ui;

namespace Noe.Web.Projections.Live;

public enum RuleIntentLanguage
{
    English,
    Portuguese
}

/// <summary>A standing instruction found in a chat message.</summary>
/// <param name="TriggerPhrase">Lower-case trigger: <c>always</c>, <c>never</c>, <c>from now on</c>, <c>when you open a pr</c>, <c>sempre</c>…</param>
/// <param name="RuleText">The normalized, capitalized rule ("Always use pnpm.").</param>
/// <param name="DedupKey">Case-, accent- and filler-insensitive key used to merge equivalent rules.</param>
public sealed record DetectedRule(string TriggerPhrase, string RuleText, string DedupKey, RuleIntentLanguage Language);

/// <summary>A request to create a routine ("create a routine to…", "every morning, …", "cria uma rotina…").</summary>
/// <param name="Explicit">The user named a routine. Implicit schedule phrasing ("every day, …") becomes a disabled draft.</param>
public sealed record DetectedRoutine(
    string Name,
    string Instruction,
    RoutineTriggerKind TriggerKind,
    string? ScheduleExpression,
    bool Explicit,
    RuleIntentLanguage Language);

/// <summary>A request to learn a reusable skill ("learn a skill for…", "cria uma skill para…").</summary>
public sealed record DetectedSkill(string Slug, string Name, string Description, RuleIntentLanguage Language);

public sealed record RuleIntentScan(
    IReadOnlyList<DetectedRule> Rules,
    IReadOnlyList<DetectedRoutine> Routines,
    IReadOnlyList<DetectedSkill> Skills)
{
    public static readonly RuleIntentScan Empty = new([], [], []);
    public bool IsEmpty => Rules.Count == 0 && Routines.Count == 0 && Skills.Count == 0;
}

/// <summary>
/// Deterministic EN + PT-BR detector for standing instructions in natural conversation. Each sentence yields at most
/// one capture, in priority order: skill request, explicit routine request, (questions stop here), implicit scheduled
/// routine, rule. Questions ("when will the build finish?", "quando vai terminar?") and narrative or one-off phrasing
/// ("whenever you're ready, merge it", "when I was…") are rejected. Fenced code and quoted lines are ignored.
/// </summary>
public static partial class RuleIntentDetector
{
    public const int MaxInputChars = 8_000;
    public const int MaxRuleChars = 400;
    private const int MaxSentences = 64;
    private const RegexOptions Opts = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;

    public static IReadOnlyList<DetectedRule> DetectRules(string? text) => Scan(text).Rules;

    public static RuleIntentScan Scan(string? text)
    {
        if (string.IsNullOrWhiteSpace(text))
            return RuleIntentScan.Empty;
        if (text.Length > MaxInputChars)
            text = text[..MaxInputChars];

        List<DetectedRule> rules = [];
        List<DetectedRoutine> routines = [];
        List<DetectedSkill> skills = [];
        HashSet<string> seen = new(StringComparer.Ordinal);
        foreach (string sentence in Sentences(text).Take(MaxSentences))
        {
            switch (ScanSentence(sentence))
            {
                case DetectedRule r when seen.Add("r:" + r.DedupKey):
                    rules.Add(r);
                    break;
                case DetectedRoutine r when seen.Add("o:" + Fold(r.Instruction)):
                    routines.Add(r);
                    break;
                case DetectedSkill s when seen.Add("s:" + s.Slug):
                    skills.Add(s);
                    break;
            }
        }
        return rules.Count == 0 && routines.Count == 0 && skills.Count == 0 ? RuleIntentScan.Empty : new(rules, routines, skills);
    }

    /// <summary>
    /// Key for semantic de-duplication: accents, case, punctuation, politeness and leading "always"/"sempre"/
    /// "remember to" are dropped ("Always use pnpm." ≡ "from now on, use pnpm" ≡ "lembre de usar pnpm" is not, being
    /// another language). Conditional rules keep their normalized condition so "when X, do Y" differs from "do Y".
    /// </summary>
    public static string DedupKey(string? triggerPhrase, string ruleText)
    {
        ArgumentNullException.ThrowIfNull(ruleText);
        string rule = StripLeadingTokens(Fold(ruleText), LeadingRuleNoise);
        string trigger = Fold(triggerPhrase ?? "");
        if (ConditionalTriggerFold().Match(trigger) is { Success: true } m)
        {
            string condition = StripLeadingTokens(trigger[m.Length..].Trim(), LeadingConditionNoise);
            return "when:" + condition + "|" + rule;
        }
        return rule;
    }

    internal static bool IsConditionalTrigger(string? triggerPhrase) =>
        !string.IsNullOrEmpty(triggerPhrase) && ConditionalTriggerFold().IsMatch(Fold(triggerPhrase));

    internal static string CollapseWhitespace(string text) => WhiteSpace().Replace(text, " ");

    /// <summary>Lower-case ASCII slug (a-z, 0-9, '-') of at most <paramref name="maxLength"/> chars; "skill" when empty.</summary>
    public static string Slugify(string? text, int maxLength = 64)
    {
        string folded = Fold(text ?? "");
        StringBuilder sb = new(folded.Length);
        foreach (char c in folded)
        {
            if (sb.Length >= maxLength) break;
            if (char.IsAsciiLetterOrDigit(c)) sb.Append(c);
            else if (sb.Length > 0 && sb[^1] != '-') sb.Append('-');
        }
        string slug = sb.ToString().Trim('-');
        return slug.Length == 0 ? "skill" : slug;
    }

    /// <summary>Lower-case, accent-free, punctuation-free, single-spaced text.</summary>
    public static string Fold(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        string decomposed = text.Normalize(NormalizationForm.FormD);
        StringBuilder sb = new(decomposed.Length);
        bool space = false;
        foreach (char raw in decomposed)
        {
            if (CharUnicodeInfo.GetUnicodeCategory(raw) == UnicodeCategory.NonSpacingMark) continue;
            char c = char.ToLowerInvariant(raw);
            if (char.IsLetterOrDigit(c) || c == '\'')
            {
                if (c == '\'') continue; // don't → dont
                if (space && sb.Length > 0) sb.Append(' ');
                space = false;
                sb.Append(c);
            }
            else space = true;
        }
        return sb.ToString();
    }

    // ---- sentence handling ----------------------------------------------------------------------------------------

    private static IEnumerable<string> Sentences(string text)
    {
        string withoutCode = FencedCode().Replace(text, "\n");
        foreach (string rawLine in withoutCode.Split('\n'))
        {
            string line = rawLine.Trim();
            if (line.Length == 0 || line.StartsWith('>')) continue;
            foreach (string part in SentenceBreak().Split(line))
            {
                string s = part.Trim();
                if (s.Length >= 4) yield return s;
            }
        }
    }

    private static object? ScanSentence(string sentence)
    {
        string s = Clean(sentence, out bool question);
        if (s.Length < 4) return null;

        if (PoliteRequest().Match(s) is { Success: true } polite)
        {
            s = s[polite.Length..].TrimStart();
            question = false;
        }

        if (DetectSkill(s) is { } skill) return skill;
        if (DetectExplicitRoutine(s) is { } routine) return routine;
        if (question) return null;
        if (DetectImplicitRoutine(s) is { } draft) return draft;
        return DetectRule(s, depth: 0);
    }

    private static string Clean(string sentence, out bool question)
    {
        string s = sentence.Trim().TrimEnd('"', '\'', ')', ']', '*', '_', ' ');
        question = s.EndsWith('?');
        s = s.TrimEnd('.', '!', '?', ';', ':', ',', ' ', '…');
        string previous;
        do
        {
            previous = s;
            s = LeadingNoise().Replace(s, "").TrimStart();
            s = TrailingPoliteness().Replace(s, "").TrimEnd('.', '!', ',', ' ');
        }
        while (s != previous && s.Length > 0);
        return WhiteSpace().Replace(s, " ");
    }

    // ---- rules ----------------------------------------------------------------------------------------------------

    private static DetectedRule? DetectRule(string s, int depth)
    {
        if (depth > 1 || s.Length < 4) return null;

        // Conditional (EN + PT): "when X, Y", "whenever X then Y", "quando X, Y", "toda vez que X, Y".
        if (ConditionalEn().Match(s) is { Success: true } en)
            return Conditional(en, RuleIntentLanguage.English);
        if (ConditionalPt().Match(s) is { Success: true } pt)
            return Conditional(pt, RuleIntentLanguage.Portuguese);

        // Standing prefix: "from now on, …" / "a partir de agora, …" (the rest may itself be conditional).
        if (StandingEn().Match(s) is { Success: true } se)
            return Standing(se, RuleIntentLanguage.English, depth);
        if (StandingPt().Match(s) is { Success: true } sp)
            return Standing(sp, RuleIntentLanguage.Portuguese, depth);

        if (DontEverEn().Match(s) is { Success: true } de)
            return Build("never", "Never " + de.Groups["act"].Value, RuleIntentLanguage.English);

        if (AlwaysNeverEn().Match(s) is { Success: true } an && !NeverMind().IsMatch(s) && !DescriptiveEn().IsMatch(an.Groups["act"].Value))
        {
            string kw = an.Groups["kw"].Value.ToLowerInvariant();
            return Build(kw, Capitalize(kw) + " " + an.Groups["act"].Value, RuleIntentLanguage.English);
        }
        if (AlwaysNeverPt().Match(s) is { Success: true } ap && !DescriptivePt().IsMatch(ap.Groups["act"].Value))
        {
            string kw = WhiteSpace().Replace(ap.Groups["kw"].Value.ToLowerInvariant(), " ");
            return Build(kw, Capitalize(kw) + " " + ap.Groups["act"].Value, RuleIntentLanguage.Portuguese);
        }

        if (RememberEn().Match(s) is { Success: true } re)
        {
            string kw = Kw(re);
            string act = re.Groups["act"].Value;
            return Build(kw, kw.EndsWith(" to", StringComparison.Ordinal) ? act : Capitalize(kw) + " " + act, RuleIntentLanguage.English);
        }
        if (RememberPt().Match(s) is { Success: true } rp)
        {
            string kw = Kw(rp);
            string act = rp.Groups["act"].Value;
            return Build(kw, kw.EndsWith(" de", StringComparison.Ordinal) ? act : Capitalize(kw) + " " + act, RuleIntentLanguage.Portuguese);
        }

        if (PreferEn().Match(s) is { Success: true } pe)
            return Build("prefer", "Prefer " + pe.Groups["act"].Value, RuleIntentLanguage.English);
        if (PreferPt().Match(s) is { Success: true } pp)
            return Build("prefira", "Prefira " + pp.Groups["act"].Value, RuleIntentLanguage.Portuguese);

        return null;
    }

    private static DetectedRule? Conditional(Match m, RuleIntentLanguage language)
    {
        string kw = WhiteSpace().Replace(m.Groups["kw"].Value.ToLowerInvariant(), " ");
        string condition = m.Groups["cond"].Value.Trim();
        string act = m.Groups["act"].Value.Trim();
        bool english = language == RuleIntentLanguage.English;
        if (condition.Length < 2 || act.Length < 3) return null;
        if (kw is "when" or "quando" or "qdo" or "qnd" && (english ? WhenQuestionEn() : WhenQuestionPt()).IsMatch(condition)) return null;
        bool plainWhen = kw is "when" or "whenever" or "quando" or "qdo" or "qnd";
        if (plainWhen && (english ? OneOffConditionEn() : OneOffConditionPt()).IsMatch(condition)) return null;
        if (Narrative().IsMatch(condition) || Narrative().IsMatch(act)) return null;
        if ((english ? NonImperativeEn() : NonImperativePt()).IsMatch(act)) return null;
        string trigger = kw + " " + condition.ToLowerInvariant();
        return Build(trigger, act, language);
    }

    private static DetectedRule? Standing(Match m, RuleIntentLanguage language, int depth)
    {
        string act = m.Groups["act"].Value.Trim();
        if (act.Length < 3) return null;
        if (DetectRule(act, depth + 1) is { } nested) return nested;
        if ((language == RuleIntentLanguage.English ? NonImperativeEn() : NonImperativePt()).IsMatch(act)) return null;
        return Build(Kw(m), act, language);
    }

    private static DetectedRule? Build(string trigger, string ruleText, RuleIntentLanguage language)
    {
        string text = Sentence(ruleText, MaxRuleChars);
        if (!text.Any(char.IsLetter) || Fold(text).Length < 3) return null;
        trigger = Truncate(WhiteSpace().Replace(trigger.Trim().ToLowerInvariant(), " "), 200);
        string key = DedupKey(trigger, text);
        return key.Length == 0 ? null : new DetectedRule(trigger, text, key, language);
    }

    private static string Kw(Match m) => WhiteSpace().Replace(m.Groups["kw"].Value.ToLowerInvariant(), " ");

    // ---- routines -------------------------------------------------------------------------------------------------

    private static DetectedRoutine? DetectExplicitRoutine(string s)
    {
        Match m = ExplicitRoutineEn().Match(s);
        RuleIntentLanguage language = RuleIntentLanguage.English;
        if (!m.Success)
        {
            m = ExplicitRoutinePt().Match(s);
            language = RuleIntentLanguage.Portuguese;
        }
        if (!m.Success) return null;
        string adjective = m.Groups["adj"].Value;
        return Routine(m.Groups["what"].Value, adjective, explicitRequest: true, language);
    }

    private static DetectedRoutine? DetectImplicitRoutine(string s)
    {
        Match m = ScheduledEn().Match(s);
        RuleIntentLanguage language = RuleIntentLanguage.English;
        Regex subject = SubjectStartEn();
        if (!m.Success)
        {
            m = ScheduledPt().Match(s);
            language = RuleIntentLanguage.Portuguese;
            subject = SubjectStartPt();
        }
        if (!m.Success) return null;
        string what = m.Groups["what"].Value.Trim();
        if (subject.IsMatch(what) || Narrative().IsMatch(what)) return null;
        return Routine(what, m.Groups["sch"].Value, explicitRequest: false, language);
    }

    private static DetectedRoutine? Routine(string what, string schedulePrefix, bool explicitRequest, RuleIntentLanguage language)
    {
        what = what.Trim();
        string? cron = null;
        RoutineTriggerKind kind = RoutineTriggerKind.Manual;

        if (TryMapSchedule(schedulePrefix, what, out string? mapped, out string remaining))
        {
            cron = mapped;
            kind = RoutineTriggerKind.Cron;
            what = remaining;
        }
        else if (AfterWorker().IsMatch(what)) kind = RoutineTriggerKind.OnWorkerComplete;
        else if (AfterTurn().IsMatch(what)) kind = RoutineTriggerKind.OnTurnComplete;
        else if (WhenIdle().IsMatch(what)) { kind = RoutineTriggerKind.Idle; cron = "30"; }

        what = what.Trim().TrimEnd('.', ',', ';', ':', ' ');
        if (what.Length < 3 || !what.Any(char.IsLetter)) return null;
        string instruction = Sentence(what, 1_000);
        string name = Truncate(Capitalize(string.Join(' ', what.Split(' ', StringSplitOptions.RemoveEmptyEntries).Take(7))), 60);
        return new DetectedRoutine(name, instruction, kind, cron, explicitRequest, language);
    }

    /// <summary>Maps "every day", "hourly", "every 15 minutes", "toda segunda às 10h"… to a 5-field UTC cron expression.</summary>
    internal static bool TryMapSchedule(string prefix, string body, out string? cron, out string remaining)
    {
        remaining = body;
        cron = null;
        string phrase;
        if (prefix.Length > 0 && SchedulePhrase().IsMatch(prefix))
            phrase = prefix;
        else if (SchedulePhrase().Match(body) is { Success: true } inBody)
        {
            phrase = inBody.Value;
            remaining = Cut(body, inBody);
        }
        else return false;

        int hour = 9, minute = 0;
        bool timed = false;
        Match at = TimeOfDay().Match(remaining);
        bool inRemaining = at.Success;
        if (!at.Success) at = TimeOfDay().Match(prefix);
        if (at.Success && int.TryParse(at.Groups["h"].Value, CultureInfo.InvariantCulture, out int h))
        {
            int min = at.Groups["m"].Success && int.TryParse(at.Groups["m"].Value, CultureInfo.InvariantCulture, out int mm) && mm is >= 0 and <= 59 ? mm : 0;
            string ampm = at.Groups["ap"].Value.ToLowerInvariant();
            if (ampm == "pm" && h < 12) h += 12;
            if (ampm == "am" && h == 12) h = 0;
            if (h is >= 0 and <= 23)
            {
                hour = h;
                minute = min;
                timed = true;
                if (inRemaining) remaining = Cut(remaining, at);
            }
        }

        string f = Fold(phrase);
        Match every = EveryN().Match(f);
        if (every.Success && int.TryParse(every.Groups["n"].Value, CultureInfo.InvariantCulture, out int n) && n > 0)
        {
            string unit = every.Groups["u"].Value;
            if (unit.StartsWith("min", StringComparison.Ordinal)) cron = n < 60 ? $"*/{n} * * * *" : "0 * * * *";
            else if (unit.StartsWith('h')) cron = n < 24 ? $"0 */{n} * * *" : "0 0 * * *";
            else cron = n < 32 ? $"{minute} {hour} */{n} * *" : $"{minute} {hour} 1 * *";
        }
        else if (Has(f, "hour", "hourly", "hora", "horaria")) cron = "0 * * * *";
        else if (Has(f, "weekday", "weekdays", "dia util", "dias uteis")) cron = $"{minute} {hour} * * 1-5";
        else if (WeekdayIndex(f) is int dow) cron = $"{minute} {hour} * * {dow}";
        else if (Has(f, "week", "weekly", "semana", "semanal", "semanalmente")) cron = $"{minute} {hour} * * 1";
        else if (Has(f, "month", "monthly", "mes", "mensal", "mensalmente")) cron = $"{minute} {hour} 1 * *";
        else if (Has(f, "night", "nightly", "noite", "noites", "noturna")) cron = timed ? $"{minute} {hour} * * *" : "0 22 * * *";
        else if (Has(f, "evening", "tarde", "tardes")) cron = timed ? $"{minute} {hour} * * *" : "0 18 * * *";
        else cron = $"{minute} {hour} * * *"; // day, daily, morning, todo dia, diariamente, manhã
        remaining = WhiteSpace().Replace(remaining.Trim().TrimStart(',', ':', '-', ' '), " ");
        return true;
    }

    private static string Cut(string text, Match m) =>
        WhiteSpace().Replace((text[..m.Index] + " " + text[(m.Index + m.Length)..]).Trim(), " ");

    private static bool Has(string folded, params string[] words)
    {
        string padded = " " + folded + " ";
        return words.Any(w => padded.Contains(" " + w + " ", StringComparison.Ordinal));
    }

    private static int? WeekdayIndex(string folded)
    {
        string[][] days =
        [
            ["sunday", "domingo"], ["monday", "segunda"], ["tuesday", "terca"], ["wednesday", "quarta"],
            ["thursday", "quinta"], ["friday", "sexta"], ["saturday", "sabado"]
        ];
        for (int i = 0; i < days.Length; i++)
            if (Has(folded, days[i]) || Has(folded, days[i].Select(d => d + "s").ToArray())) return i;
        return null;
    }

    // ---- skills ---------------------------------------------------------------------------------------------------

    private static DetectedSkill? DetectSkill(string s)
    {
        Match m = SkillEn().Match(s);
        RuleIntentLanguage language = RuleIntentLanguage.English;
        if (!m.Success) m = LearnHowEn().Match(s);
        if (!m.Success)
        {
            language = RuleIntentLanguage.Portuguese;
            m = SkillPt().Match(s);
            if (!m.Success) m = LearnHowPt().Match(s);
        }
        if (!m.Success) return null;
        string what = m.Groups["what"].Value.Trim().TrimEnd('.', ',', ';', ':', ' ');
        if (what.Length < 3 || !what.Any(char.IsLetter)) return null;
        string[] words = what.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        string slug = Slugify(string.Join(' ', words.Where(w => !SlugStopWords.Contains(Fold(w))).Take(6)), 48);
        string name = Truncate(Capitalize(string.Join(' ', words.Take(8))), 80);
        string description = Truncate((language == RuleIntentLanguage.English ? "Use when the task involves " : "Use quando a tarefa envolver ")
            + LowerFirst(what.TrimEnd('.')) + ".", 400);
        return new DetectedSkill(slug, name, description, language);
    }

    private static readonly HashSet<string> SlugStopWords = new(StringComparer.Ordinal)
    {
        "a", "an", "the", "to", "for", "of", "and", "on", "in", "how", "o", "os", "as", "de", "do", "da", "dos", "das",
        "para", "pra", "um", "uma", "e", "como", "no", "na", "em"
    };

    // ---- text helpers ---------------------------------------------------------------------------------------------

    private static readonly HashSet<string> LeadingRuleNoise = new(StringComparer.Ordinal)
    {
        "always", "please", "pls", "por", "favor", "you", "u", "we", "should", "must", "sempre", "voce", "vc", "voces",
        "deve", "devem", "precisa", "remember", "to", "lembre", "lembra", "de", "then", "entao", "kindly"
    };

    private static readonly HashSet<string> LeadingConditionNoise = new(StringComparer.Ordinal)
    {
        "you", "u", "we", "i", "voce", "vc", "eu", "nos", "a", "gente"
    };

    private static string StripLeadingTokens(string folded, HashSet<string> noise)
    {
        string[] tokens = folded.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        int i = 0;
        while (i < tokens.Length - 1 && noise.Contains(tokens[i])) i++;
        return string.Join(' ', tokens[i..]);
    }

    private static string Sentence(string text, int max)
    {
        string t = Truncate(WhiteSpace().Replace(text.Trim(), " ").TrimEnd(',', ';', ':', ' '), max - 1);
        t = Capitalize(t);
        return t.Length > 0 && ".!?)`\"".Contains(t[^1], StringComparison.Ordinal) ? t : t + ".";
    }

    internal static string Truncate(string text, int max)
    {
        if (text.Length <= max) return text;
        int cut = text.LastIndexOf(' ', max - 1);
        return (cut > max / 2 ? text[..cut] : text[..(max - 1)]).TrimEnd() + "…";
    }

    internal static string Capitalize(string text) =>
        text.Length == 0 ? text : char.ToUpperInvariant(text[0]) + text[1..];

    private static string LowerFirst(string text) =>
        text.Length > 1 && char.IsUpper(text[0]) && !char.IsUpper(text[1]) ? char.ToLowerInvariant(text[0]) + text[1..] : text;

    // ---- patterns -------------------------------------------------------------------------------------------------

    [GeneratedRegex(@"```.*?(```|$)", RegexOptions.Singleline)]
    private static partial Regex FencedCode();

    [GeneratedRegex(@"(?<=[.!?;])\s+(?=\S)|(?<=\?)(?=\S)")]
    private static partial Regex SentenceBreak();

    [GeneratedRegex(@"\s+")]
    private static partial Regex WhiteSpace();

    [GeneratedRegex(@"^(?:[-*•+]\s+|\d{1,3}[.)]\s+|\[[ x]\]\s+|(?:please|pls|plz|kindly|also|and|so|ok(?:ay)?|hey|hi|btw|oh|ah|reminder|note|fyi|important|por\s+favor|lembrete|nota|importante|pfv|pf|tamb[eé]m|e|ent[aã]o|beleza|blz|oi|ol[aá]|bot|noe)\b[,:!]?\s*)", Opts)]
    private static partial Regex LeadingNoise();

    [GeneratedRegex(@"[,\s]+(?:please|pls|plz|thanks|thank\s+you|ty|ok|por\s+favor|pfv|pf|obrigad[oa]|valeu|t[aá]|ok\?)$", Opts)]
    private static partial Regex TrailingPoliteness();

    [GeneratedRegex(@"^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|(?:voc[eê]\s+|vc\s+|tu\s+)?(?:pode|podes|poderia|consegue|conseguiria)\s+(?:por\s+favor\s+)?)", Opts)]
    private static partial Regex PoliteRequest();

    [GeneratedRegex(@"^(?<kw>whenever|when|every\s+time|each\s+time|any\s*time|anytime)\s+(?<cond>[^,:]{2,160}?)\s*(?:,|:|\s+then\b)\s*(?:then\s+)?(?<act>.{3,})$", Opts)]
    private static partial Regex ConditionalEn();

    [GeneratedRegex(@"^(?<kw>sempre\s+que|toda\s+vez\s+que|todas\s+as\s+vezes\s+(?:que|em\s+que)|cada\s+vez\s+que|quando|qdo|qnd)\s+(?<cond>[^,:]{2,160}?)\s*(?:,|:|\s+ent[aã]o\b)\s*(?:ent[aã]o\s+)?(?<act>.{3,})$", Opts)]
    private static partial Regex ConditionalPt();

    [GeneratedRegex(@"^(?:whenever|when|every time|each time|any ?time|anytime|sempre que|toda vez que|todas as vezes (?:que|em que)|cada vez que|quando|qdo|qnd)\b")]
    private static partial Regex ConditionalTriggerFold();

    [GeneratedRegex(@"^(?:will|is|are|was|were|does|do|did|can|could|should|would|has|have|had|am|shall|might|may|exactly|ever)\b", Opts)]
    private static partial Regex WhenQuestionEn();

    [GeneratedRegex(@"^(?:vai|v[aã]o|vou|vamos|[eé]|foi|ser[aá]|seria|fica|ficar[aá]|estar[aá]|posso|pode|podemos|devo|sai|sair[aá]|termina|terminar[aá]|chega|chegar[aá]|come[cç]a|come[cç]ar[aá]|exatamente)\b", Opts)]
    private static partial Regex WhenQuestionPt();

    [GeneratedRegex(@"^(?:you(?:'re|\s+are)\s+(?:ready|done|free|finished)|you\s+(?:can|finish|get\s+(?:a\s+)?(?:chance|minute|moment)|have\s+(?:a\s+)?(?:time|chance|minute|moment|sec))|possible|convenient|ready|done|it'?s\s+(?:done|ready)|you\s+get\s+back)\b", Opts)]
    private static partial Regex OneOffConditionEn();

    [GeneratedRegex(@"^(?:(?:voc[eê]|vc)\s+)?(?:terminar|acabar|puder|der|conseguir|tiver\s+(?:um\s+)?tempo|estiver\s+pront[oa]|voltar)\b|^poss[ií]vel\b|^der\b", Opts)]
    private static partial Regex OneOffConditionPt();

    [GeneratedRegex(@"\b(?:was|were|yesterday|last\s+(?:time|night|week|month|year)|earlier\s+today|ago|used\s+to|foi|era|estava|ontem|semana\s+passada|m[eê]s\s+passado|da\s+[uú]ltima\s+vez)\b", Opts)]
    private static partial Regex Narrative();

    [GeneratedRegex(@"^(?:i|he|she|they|i'm|i've|it\s+(?:was|did|had|happened)|there\s+(?:was|were)|that\s+(?:was|is)|what|why|how|who|where|is|are|does|do\s+you)\b", Opts)]
    private static partial Regex NonImperativeEn();

    [GeneratedRegex(@"^(?:eu|ele|ela|eles|elas|o\s+que|por\s*que|como|quem|onde|[eé]\s|foi)\b", Opts)]
    private static partial Regex NonImperativePt();

    [GeneratedRegex(@"^(?<kw>from\s+now\s+on|going\s+forward|moving\s+forward|henceforth|in\s+the\s+future|from\s+here\s+on(?:\s+out)?|as\s+a\s+(?:general\s+)?rule)\s*[,:\-–—]?\s*(?<act>.{3,})$", Opts)]
    private static partial Regex StandingEn();

    [GeneratedRegex(@"^(?<kw>a\s+partir\s+de\s+agora|de\s+agora\s+em\s+diante|daqui\s+(?:pra|para)\s+frente|daqui\s+em\s+diante|como\s+regra(?:\s+geral)?)\s*[,:\-–—]?\s*(?<act>.{3,})$", Opts)]
    private static partial Regex StandingPt();

    [GeneratedRegex(@"^(?:you\s+)?(?:don'?t|do\s+not|dont)\s+ever\s+(?<act>.{2,})$", Opts)]
    private static partial Regex DontEverEn();

    [GeneratedRegex(@"^(?:(?:you|we|u|y'all|you\s+guys)\s+)?(?:(?:should|must|need\s+to|have\s+to|gotta|shall|will)\s+)?(?<kw>always|never)\s+(?:ever\s+)?(?<act>.{2,})$", Opts)]
    private static partial Regex AlwaysNeverEn();

    [GeneratedRegex(@"^never\s*mind\b|^nevermind\b", Opts)]
    private static partial Regex NeverMind();

    [GeneratedRegex(@"^(?:been|was|were|is|are|happens?|happened|seems?|did|had|has|works?|fails?|breaks?|gets?|knew|know)\b", Opts)]
    private static partial Regex DescriptiveEn();

    [GeneratedRegex(@"^(?:(?:voc[eê]|vc|voc[eê]s|tu|a\s+gente|n[oó]s)\s+)?(?:(?:deve|devem|precisa|precisam|tem\s+que|tens\s+que|t[eê]m\s+que|deveria|vai)\s+)?(?<kw>sempre|nunca\s+mais|nunca|jamais)\s+(?<act>.{2,})$", Opts)]
    private static partial Regex AlwaysNeverPt();

    [GeneratedRegex(@"^(?:foi|era|[eé]\s|acontece|aconteceu|deu|tinha|esteve|funciona|funcionou|quebra|quebrou|falha|falhou|que\b)", Opts)]
    private static partial Regex DescriptivePt();

    [GeneratedRegex(@"^(?<kw>remember\s+to|make\s+sure\s+(?:to|that|you)|be\s+sure\s+to|don'?t\s+forget\s+to|do\s+not\s+forget\s+to|ensure\s+(?:that\s+)?you|keep\s+in\s+mind\s+to)\s+(?<act>.{2,})$", Opts)]
    private static partial Regex RememberEn();

    [GeneratedRegex(@"^(?<kw>lembr[ae](?:-se)?\s+de|lembre\s+de|n[aã]o\s+esque[cç]a\s+de|n[aã]o\s+esquece\s+de|certifique-se\s+de|se\s+certifique\s+de|certifica\s+de|garanta\s+que|tenha\s+certeza\s+de)\s+(?<act>.{2,})$", Opts)]
    private static partial Regex RememberPt();

    [GeneratedRegex(@"^(?:(?:i|we)\s+(?:would\s+|always\s+)?)?(?:prefer|preferably\s+use)\s+(?<act>.{2,})$", Opts)]
    private static partial Regex PreferEn();

    [GeneratedRegex(@"^(?:(?:eu|n[oó]s|a\s+gente)\s+)?(?:prefira|prefiro|preferimos|d[eê]\s+prefer[eê]ncia\s+(?:a|ao|à|aos|às|para|pra|por))\s+(?<act>.{2,})$", Opts)]
    private static partial Regex PreferPt();

    [GeneratedRegex(@"\b(?:create|make|set\s*up|add|schedule|start|build)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:new\s+)?(?<adj>daily|weekly|hourly|nightly|monthly)?\s*(?:recurring\s+)?(?:routine|recurring\s+task|cron\s+job|cron|scheduled\s+(?:task|job)|automation)\s*(?:to|that|for|which|:|-|–)\s*(?<what>.{3,})$", Opts)]
    private static partial Regex ExplicitRoutineEn();

    [GeneratedRegex(@"\b(?:cri[ae]|crie|fa[cç]a|faz|configur[ae]|adicion[ae]|agend[ae]|mont[ae])\s+(?:uma\s+)?(?:nova\s+)?(?:rotina|tarefa\s+(?:recorrente|agendada)|automa[cç][aã]o|cron)\s*(?<adj>di[aá]ria|semanal|noturna|mensal|hor[aá]ria)?\s*(?:para|pra|que|de|:|-|–)\s*(?<what>.{3,})$", Opts)]
    private static partial Regex ExplicitRoutinePt();

    [GeneratedRegex(@"^(?<sch>(?:every\s+(?:single\s+)?(?:day|morning|evening|night|hour|week|weekday|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,3}\s+(?:minutes?|mins?|hours?|hrs?|days?))|daily|hourly|weekly|nightly|monthly|each\s+(?:day|morning|evening|night|week|hour))(?:\s+at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?)\s*[,:\-–]?\s*(?<what>.{3,})$", Opts)]
    private static partial Regex ScheduledEn();

    [GeneratedRegex(@"^(?<sch>(?:todo\s+dia|todos\s+os\s+dias|diariamente|toda\s+manh[aã]|todas\s+as\s+manh[aã]s|toda\s+noite|todas\s+as\s+noites|toda\s+tarde|toda\s+hora|de\s+hora\s+em\s+hora|toda\s+semana|semanalmente|todo\s+m[eê]s|mensalmente|toda\s+(?:segunda|ter[cç]a|quarta|quinta|sexta)(?:-feira)?|todo\s+(?:s[aá]bado|domingo)|a\s+cada\s+\d{1,3}\s+(?:minutos?|horas?|dias?))(?:\s+[àa]s?\s+\d{1,2}(?:h|:)\d{0,2})?)\s*[,:\-–]?\s*(?<what>.{3,})$", Opts)]
    private static partial Regex ScheduledPt();

    [GeneratedRegex(@"^(?:i|we|it|there|the|this|that|he|she|they|my|our|its|nothing|something|someone|everything)\b", Opts)]
    private static partial Regex SubjectStartEn();

    [GeneratedRegex(@"^(?:eu|n[oó]s|a\s+gente|o|a|os|as|ele|ela|eles|elas|isso|isto|tem|h[aá]|meu|minha|nosso|nossa|algu[eé]m|nada|tudo)\b", Opts)]
    private static partial Regex SubjectStartPt();

    [GeneratedRegex(@"\b(?:every\s+(?:single\s+)?(?:day|morning|evening|night|hour|week|weekday|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,3}\s+(?:minutes?|mins?|hours?|hrs?|days?))|daily|hourly|weekly|nightly|monthly|on\s+weekdays|each\s+(?:day|morning|evening|night|week|hour)|todo\s+dia|todos\s+os\s+dias|diariamente|toda\s+manh[aã]|todas\s+as\s+manh[aã]s|toda\s+noite|todas\s+as\s+noites|toda\s+tarde|toda\s+hora|de\s+hora\s+em\s+hora|toda\s+semana|semanalmente|todo\s+m[eê]s|mensalmente|toda\s+(?:segunda|ter[cç]a|quarta|quinta|sexta)(?:-feira)?|todo\s+(?:s[aá]bado|domingo)|a\s+cada\s+\d{1,3}\s+(?:minutos?|horas?|dias?)|di[aá]ria|semanal|noturna|mensal|hor[aá]ria)\b", Opts)]
    private static partial Regex SchedulePhrase();

    [GeneratedRegex(@"(?:\bat\s+(?<h>\d{1,2})(?::(?<m>\d{2})\s*(?<ap>am|pm)?|\s*(?<ap>am|pm))\b|\b[àa]s?\s+(?<h>\d{1,2})(?:h|:)(?<m>\d{2})?\b)", Opts)]
    private static partial Regex TimeOfDay();

    [GeneratedRegex(@"(?:every|a cada)\s+(?<n>\d{1,3})\s+(?<u>minutes?|mins?|minutos?|hours?|hrs?|horas?|days?|dias?)")]
    private static partial Regex EveryN();

    [GeneratedRegex(@"\b(?:after\s+(?:each|every|a)\s+worker|when(?:ever)?\s+(?:a\s+)?worker\s+(?:finishes|completes|is\s+done)|on\s+worker\s+complet\w*|quando\s+(?:um\s+)?worker\s+(?:terminar|concluir|acabar)|ap[oó]s\s+cada\s+worker)\b", Opts)]
    private static partial Regex AfterWorker();

    [GeneratedRegex(@"\b(?:after\s+(?:each|every)\s+(?:turn|reply|response|answer|message)|ap[oó]s\s+cada\s+(?:turno|resposta|mensagem))\b", Opts)]
    private static partial Regex AfterTurn();

    [GeneratedRegex(@"\b(?:when(?:ever)?\s+(?:the\s+project\s+is\s+|you(?:'re|\s+are)\s+|it'?s\s+)?idle|quando\s+(?:estiver\s+)?ocios[oa])\b", Opts)]
    private static partial Regex WhenIdle();

    [GeneratedRegex(@"\b(?:learn|create|make|save|write|add|build|draft)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:new\s+)?(?:reusable\s+)?skill\s*(?:for|to|on|about|that|which|covering|:|-|–)\s*(?<what>.{3,})$", Opts)]
    private static partial Regex SkillEn();

    [GeneratedRegex(@"^learn\s+how\s+to\s+(?<what>.{3,})$", Opts)]
    private static partial Regex LearnHowEn();

    [GeneratedRegex(@"\b(?:aprend[ae]|cri[ae]|crie|fa[cç]a|faz|salv[ae]|escrev[ae]|adicion[ae]|mont[ae])\s+(?:uma\s+)?(?:nova\s+)?(?:skill|habilidade|compet[eê]ncia)\s*(?:para|pra|de|sobre|que|:|-|–)\s*(?<what>.{3,})$", Opts)]
    private static partial Regex SkillPt();

    [GeneratedRegex(@"^aprend[ae]\s+a\s+(?<what>.{3,})$", Opts)]
    private static partial Regex LearnHowPt();
}
