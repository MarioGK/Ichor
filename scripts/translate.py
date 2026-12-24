#!/usr/bin/env python3
"""Fills web/words/<language>.tsv with the texts that have no translation yet, using the cheap model of AGENTS.md.

    scripts/translate.py                 the texts that the last journey listed in out/journey/texts.txt
    scripts/translate.py --code          every text in brain, kit and web too
    scripts/translate.py --check         changes nothing, and says how many are missing
    scripts/translate.py de sv           only these languages

Lines that are there already never change, so a person can correct them. An answer that loses a number, a name or a sign is
not taken, and that text stays English. See brain/words.blood for the form of a line.
"""
import concurrent.futures, glob, json, os, re, subprocess, sys, threading, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)
NAMES = {'de': 'German', 'es': 'Spanish', 'fr': 'French', 'ja': 'Japanese', 'ko': 'Korean', 'pl': 'Polish', 'pt-BR': 'Brazilian Portuguese', 'ru': 'Russian', 'sv': 'Swedish', 'zh-CN': 'Simplified Chinese'}
# The words that must be the same everywhere: thread, turn, room, project, mission, routine, workspace, settings, server, playbook, secret, skill, question, to settle a thread, to snooze
WORDS = {
    'de': 'Thread, Durchgang, Raum, Projekt, Mission, Routine, Arbeitsbereich, Einstellungen, Server, Ablauf, Geheimnis, Skill, Frage, abschließen, zurückstellen. Address the reader with "du"',
    'es': 'hilo, turno, sala, proyecto, misión, rutina, espacio de trabajo, ajustes, servidor, guía, secreto, skill, pregunta, cerrar, posponer. Address the reader with "tú"',
    'fr': 'fil, tour, salon, projet, mission, routine, espace de travail, réglages, serveur, scénario, secret, skill, question, clore, mettre en veille. Address the reader with "vous"',
    'ja': 'スレッド, ターン, ルーム, プロジェクト, ミッション, ルーチン, ワークスペース, 設定, サーバー, プレイブック, シークレット, スキル, 質問, 完了にする, スヌーズ',
    'ko': '스레드, 턴, 룸, 프로젝트, 미션, 루틴, 워크스페이스, 설정, 서버, 플레이북, 시크릿, 스킬, 질문, 완료 처리, 다시 알림',
    'pl': 'wątek, tura, pokój, projekt, misja, rutyna, obszar roboczy, ustawienia, serwer, scenariusz, sekret, skill, pytanie, zamknąć, odłożyć. Address the reader informally',
    'pt-BR': 'conversa, turno, sala, projeto, missão, rotina, espaço de trabalho, configurações, servidor, roteiro, segredo, skill, pergunta, concluir, adiar. Address the reader with "você"',
    'ru': 'тред, ход, комната, проект, миссия, рутина, рабочее пространство, настройки, сервер, сценарий, секрет, навык, вопрос, завершить, отложить. Address the reader with "вы"',
    'sv': 'tråd, tur, rum, projekt, uppdrag, rutin, arbetsyta, inställningar, server, handbok, hemlighet, skill, fråga, avsluta, skjuta upp. Address the reader with "du"',
    'zh-CN': '线程, 轮次, 房间, 项目, 任务, 例程, 工作区, 设置, 服务器, 剧本, 密钥, 技能, 问题, 完结, 稍后提醒',
}
NUMBER = re.compile(r'\d(?:\d|[.,](?=\d))*')
FORMS = re.compile(r'\{[^{}|]*(?:\|[^{}|]*){1,2}\}')

def table(language):
    path = f'web/words/{language}.tsv'
    out = {}
    if os.path.exists(path):
        for line in open(path, encoding='utf-8'):
            key, tab, value = line.rstrip('\n').partition('\t')
            if tab: out[key] = value
    return out

def listed():
    try: return [l.split('\t')[0] for l in open('out/journey/texts.txt', encoding='utf-8').read().split('\n') if l.split('\t')[0]]
    except FileNotFoundError: return []

def of_code():
    """Texts of the code. What is put into a text becomes `#` when it counts something, and otherwise `*`."""
    out = []
    def add(text):
        text = NUMBER.sub('#', text.strip())
        if text.count('*') < 2 and re.search('[A-Za-z]{2}', re.sub(r'[*#]', '', text)) and '\t' not in text and '\n' not in text: out.append(text)
    for path in sorted(glob.glob('brain/*.blood') + glob.glob('kit/*.blood')):
        if re.search(r'(tools?|prompt|words|args)\.blood$', path): continue
        for line in open(path, encoding='utf-8'):
            if line.strip().startswith(('//', '@')): continue
            for part in strings(line):
                if looks(part): add(part)
    for path in sorted(glob.glob('web/*.js')):
        if 'datastar' in path or path.endswith('sw.js'): continue
        for line in open(path, encoding='utf-8'):
            if line.strip().startswith('//'): continue
            for m in re.finditer(r"'((?:[^'\\]|\\.)*)'", line):
                if re.match(r"[A-Z][a-z]+( [a-z]|$|[.…])", m[1]) and '$' not in m[1] and '<' not in m[1]: add(m[1].replace("\\'", "'"))
    return out

def strings(line):
    """The strings of a line of Blood, with what stands in ${...} already replaced."""
    i = 0
    while i < len(line):
        if line[i] != '"': i += 1; continue
        i += 1; text = ''
        while i < len(line) and line[i] != '"':
            if line[i] == '\\' and i + 1 < len(line): text += {'n': '\n', 't': '\t'}.get(line[i + 1], line[i + 1]); i += 2
            elif line.startswith('$$', i): text += '$'; i += 2
            elif line.startswith('${', i):
                depth, j = 1, i + 2
                while j < len(line) and depth: depth += {'{': 1, '}': -1}.get(line[j], 0); j += 1
                text += '#' if re.search(r'\blen\(\)|\bcount|\bnumber|\bleft\b|\bmost\b|\bn\b| / ', line[i:j]) and '"' not in line[i:j] else '*'; i = j
            elif line[i] == '$' and re.match(r'\$[a-z_]+', line[i:]):
                name = re.match(r'\$([a-z_]+)', line[i:])[1]
                text += '#' if name in ('n', 'count', 'left', 'days', 'open', 'news', 'hours', 'minutes', 'all', 'from', 'number') else '*'; i += len(name) + 1
            else: text += line[i]; i += 1
        i += 1
        yield text

def looks(text):
    """Whether it is a text for people: a sentence, or words that begin with a capital letter."""
    if len(text) < 2 or re.search(r'[<>{}\\]|=>|&&|\|\||::|^(https?:|[/@.#-])|^\*?[\w.-]*[/:=][\w./*#-]*$|"', text): return False
    if re.match(r'[A-Z][a-z]', text) or re.match(r'[*#] [a-z]', text): return True
    return ' ' in text and text[0].islower() and text[-1] in '.?…' and len(text) > 12

def ask(language, texts):
    system = (f'You translate the interface of Noe, a web app in which people talk to bots and coding agents, from English into {NAMES[language]}. Write what a native designer would write: short, plain, natural, sentence case. '
        f'Use these words, in this order for thread, turn, room, project, mission, routine, workspace, settings, server, playbook, secret, skill, question, settle, snooze: {WORDS[language]}. '
        'Keep names of products, code, commands and paths: Noe, Claude, Codex, OpenCode, Antigravity, GitHub, MCP, Open VSX, Markdown, CSS. '
        '"#" stands for a number and "*" for a name or another text: keep each of them exactly as often, never add one. When a word depends on the number, write its forms as {one|many}'
        + (', or {one|few|many},' if language in ('ru', 'pl') else '') + ' right where the word stands. Keep signs such as ·, …, ? and the lack of a full stop. '
        'You get a JSON list of texts. Answer only with a JSON list of their translations, in the same order and of the same length.')
    body = json.dumps(texts, ensure_ascii=False)
    base, token = os.environ.get('ANTHROPIC_BASE_URL'), os.environ.get('ANTHROPIC_AUTH_TOKEN')
    if base and token:
        request = urllib.request.Request(base.rstrip('/') + '/v1/messages', method='POST', headers={'Authorization': 'Bearer ' + token, 'anthropic-version': '2023-06-01', 'content-type': 'application/json'},
            data=json.dumps({'model': 'claude-haiku-5-5', 'max_tokens': 16000, 'system': system, 'messages': [{'role': 'user', 'content': body}]}).encode())
        with urllib.request.urlopen(request, timeout=240) as answer: said = ''.join(p.get('text', '') for p in json.load(answer)['content'])
    else:
        said = subprocess.run(['claude', '-p', '--model', 'haiku', '--tools', '', '--system-prompt', system], input=body, capture_output=True, text=True, timeout=300, check=True).stdout
    got = json.loads(said[said.index('['):said.rindex(']') + 1])
    if len(got) != len(texts): raise ValueError(f'{len(got)} answers for {len(texts)} texts')
    return got

def good(key, value):
    if not isinstance(value, str) or not value.strip() or '\t' in value or '\n' in value: return False
    bare = FORMS.sub('', value)
    if '{' in bare or '}' in bare: return False
    # A number may stand inside of the forms too.
    return value.count('*') == key.count('*') and max(bare.count('#'), value.count('#')) == key.count('#')

def main():
    args = sys.argv[1:]
    languages = [a for a in args if a in NAMES] or list(NAMES)
    texts = listed() + (of_code() if '--code' in args else [])
    keys = sorted({t for t in texts if len(t) < 600 and t.count('*') < 2})
    if '--check' in args:
        for l in languages: print(l, len([k for k in keys if k not in table(l)]), 'of', len(keys), 'missing')
        return
    model = subprocess.run(['scripts/live-test-model.sh', 'claude', 'haiku'], capture_output=True, text=True)
    if model.returncode: sys.exit(model.stderr)
    lock, jobs, taken = threading.Lock(), [], {l: 0 for l in languages}
    for l in languages:
        have = table(l)
        want = [k for k in keys if k not in have]
        jobs += [(l, want[i:i + 50]) for i in range(0, len(want), 50)]
    def work(job):
        language, batch = job
        left = batch
        for _ in range(3):
            if not left: return
            try: pairs = list(zip(left, ask(language, left)))
            except Exception as error:
                print(f'{language}: {str(error)[:160]}', file=sys.stderr); continue
            fine = [(k, v.strip()) for k, v in pairs if good(k, v)]
            with lock:
                with open(f'web/words/{language}.tsv', 'a', encoding='utf-8') as out: out.writelines(f'{k}\t{v}\n' for k, v in fine)
                taken[language] += len(fine)
            done = {k for k, _ in fine}
            left = [k for k in left if k not in done]
        if left: print(f'{language}: no good answer for {left[:4]}', file=sys.stderr)
    with concurrent.futures.ThreadPoolExecutor(8) as pool: list(pool.map(work, jobs))
    for l in languages:
        lines = sorted(table(l).items())
        with open(f'web/words/{l}.tsv', 'w', encoding='utf-8') as out: out.writelines(f'{k}\t{v}\n' for k, v in lines)
        print(l, taken[l], 'new,', len(lines), 'in all')

main()
