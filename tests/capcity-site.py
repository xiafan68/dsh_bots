"""Own a disposable Capcity instance and a real PostgreSQL snapshot. No live account."""
import os, sys, time, socket, subprocess, secrets, tempfile, threading, contextlib
from pathlib import Path

@contextlib.contextmanager
def serve_site(root):
    import uvicorn
    import psycopg
    base=Path(root).resolve()
    if not (base/"src/capcity/api.py").is_file():
        raise ValueError("Missing Capcity checkout")
    for name in list(os.environ):
        if name.startswith("CAPCITY_"):
            del os.environ[name]
    pw=secrets.token_urlsafe(24)
    name="dsh-case-"+secrets.token_hex(6)
    def docker(*args):
        return subprocess.check_output(["docker",*args],text=True,timeout=60,
            env={**os.environ,"POSTGRES_PASSWORD":pw}).strip()
    docker("run","--pull=never","--rm","-d","--name",name,"-p","127.0.0.1::5432","-e","POSTGRES_PASSWORD","postgres:17")
    try:
        port=int(docker("port",name,"5432/tcp").split(":")[-1])
        with tempfile.TemporaryDirectory(prefix="dsh-capcity-") as tmp:
            d=Path(tmp)
            os.environ.update(CAPCITY_STORAGE="pg", CAPCITY_PG_DSN=f"host=127.0.0.1 port={port} dbname=postgres user=postgres password={pw}",
                CAPCITY_AUTH_SECRET=str(d/"auth_secret"),CAPCITY_DB_PATH=str(d/"metrics.sqlite3"),
                CAPCITY_GRAPH=str(d/"test.kuzu"), CAPCITY_TS_DIR=str(d/"ts"))
            sys.path.insert(0,str(base/"src"))
            from capcity.storage import pg,watch_snapshot,holdings
            for _ in range(100):
                try:
                    conn=pg.connect(os.environ["CAPCITY_PG_DSN"])
                    break
                except psycopg.OperationalError:
                    time.sleep(.25)
            else:
                raise RuntimeError("Isolated Postgres unavailable")
            with conn:
                pg.apply_schema(conn)
                for ddl in pg.extra_schema_ddl():
                    conn.execute(ddl)
                holdings.init_holdings_schema(conn)
                # Synthetic research records. Capcity reads these through its normal snapshot API.
                data=[]
                for i,label in enumerate(["清溪精密","南桥能源","星湾材料","北岸设备","晴川科技","远山制造","蓝湖材料","青松电子"]):
                    needing=i<3
                    data.append(dict(security_id="stock_"+str(990010+i),name=label,needs_action=needing,
                        recent_hv_count=[1,4,2,0,0,1,0,0][i],strategy_ids=["S1b"],last_close=32+i,
                        advice_tone="warn" if needing else "mut",advice_label="待核对" if needing else "维持",
                        advice_reason=["策略信号出现变化","最新公告需要复核","目标权重发生变化"][i] if needing else "策略目标没有变化",
                        actual_weight=0,target_weight=0))
                # Random IDs and a different order from the baseline, with fixed business facts.
                ids=secrets.SystemRandom().sample(range(910000,990000),len(data))
                for row,code in zip(data,ids):
                    row["security_id"]="stock_"+str(code)
                data[:3]=[data[2],data[0],data[1]]
                watch_snapshot.refresh(conn,lambda:dict(items=data))
            from capcity import api
            api.DB_PATH=d/"metrics.sqlite3"
            sock=socket.socket()
            sock.bind(("127.0.0.1",0))
            url="http://127.0.0.1:"+str(sock.getsockname()[1])
            server=uvicorn.Server(uvicorn.Config(api.app,log_level="error",access_log=False,lifespan="off"))
            thread=threading.Thread(target=lambda:server.run(sockets=[sock]),daemon=True)
            thread.start()
            try:
                for _ in range(100):
                    if server.started:break
                    time.sleep(.05)
                if not server.started: raise RuntimeError("Startup failed")
                yield url
            finally:
                server.should_exit=True
                thread.join(timeout=5)
                sock.close()
    finally:
        docker("stop","-t","2",name)

if __name__=="__main__":
    with serve_site(sys.argv[1]) as url:
        import requests
        out=Path(sys.argv[2])
        password=secrets.token_urlsafe(25)+"Aa9!"
        r=requests.post(url+"/v1/auth/setup",json={"password":password},timeout=10)
        r.raise_for_status()
        try:
            (out/"test-login").write_text(password,encoding="utf8")
            (out/"origin").write_text(url,encoding="utf8")
            for _ in range(1800):
                if (out/"stop").exists(): break
                log=out.parent/"measurements.jsonl"
                if log.is_file() and log.read_bytes().rstrip().endswith(b'{"done":true}'): break
                time.sleep(1)
        finally:
            (out/"test-login").unlink(missing_ok=True)
            (out/"origin").unlink(missing_ok=True)
