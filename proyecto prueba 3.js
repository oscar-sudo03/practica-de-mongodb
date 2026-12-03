const express = require("express");
const { MongoClient, ObjectId } = require("mongodb");
const { createClient } = require("redis");
const { randomUUID } = require("crypto");

const app = express();
app.use(express.json());

const PORT = 3000;
const MONGO_URI = "mongodb://127.0.0.1:27017";
const DB_NAME = "tiendaVideojuegos";

const REDIS_URL = "redis://127.0.0.1:6379";
const TTL_CACHE_SEGUNDOS = 60;
const TTL_SESION_SEGUNDOS = 120;

const client = new MongoClient(MONGO_URI);
let db;

const redis = createClient({
  url: REDIS_URL,
  socket: { reconnectStrategy: false },
});
redis.on("error", () => {});

async function leerCache(clave) {
  if (!redis.isReady) return null;
  try {
    const texto = await redis.get(clave);
    return texto ? JSON.parse(texto) : null;
  } catch {
    return null;
  }
}

async function guardarCache(clave, datos) {
  if (!redis.isReady) return;
  try {
    await redis.set(clave, JSON.stringify(datos), { EX: TTL_CACHE_SEGUNDOS });
  } catch {}
}

async function borrarCache() {
  if (!redis.isReady) return;
  try {
    for await (const clave of redis.scanIterator({ MATCH: "cache:*", COUNT: 100 })) {
      await redis.del(clave);
    }
  } catch {}
}

async function cache(req, res, next) {
  const clave = "cache:" + req.originalUrl;
  const guardado = await leerCache(clave);

  if (guardado !== null) {
    res.set("X-Cache", "HIT");
    return res.json(guardado);
  }

  res.set("X-Cache", "MISS");
  const jsonOriginal = res.json.bind(res);
  res.json = (datos) => {
    if (res.statusCode === 200) guardarCache(clave, datos);
    return jsonOriginal(datos);
  };
  next();
}

async function contarConsulta(req, res, next) {
  if (redis.isReady && ObjectId.isValid(req.params.id)) {
    try {
      await redis.zIncrBy("ranking:consultas", 1, req.params.id);
    } catch {}
  }
  next();
}

function validarVideojuego(body) {
  const errores = [];
  const textoOk = (v) => typeof v === "string" && v.trim() !== "";

  if (!textoOk(body.titulo)) errores.push("titulo es obligatorio (texto)");
  if (!textoOk(body.plataforma)) errores.push("plataforma es obligatoria (texto)");
  if (!textoOk(body.genero)) errores.push("genero es obligatorio (texto)");
  if (typeof body.precio !== "number" || body.precio < 0)
    errores.push("precio debe ser un número mayor o igual a 0");
  if (!Number.isInteger(body.stock) || body.stock < 0)
    errores.push("stock debe ser un entero mayor o igual a 0");

  return errores;
}

function limpiarVideojuego(body) {
  return {
    titulo: body.titulo.trim(),
    plataforma: body.plataforma.trim(),
    genero: body.genero.trim(),
    precio: body.precio,
    stock: body.stock,
  };
}

app.post("/api/videojuegos", async (req, res, next) => {
  try {
    const errores = validarVideojuego(req.body);
    if (errores.length > 0) return res.status(400).json({ errores });

    const nuevo = limpiarVideojuego(req.body);
    const resultado = await db.collection("videojuegos").insertOne(nuevo);
    await borrarCache();
    res.status(201).json({ _id: resultado.insertedId, ...nuevo });
  } catch (error) {
    if (error.code === 11000)
      return res.status(409).json({ error: "Ya existe un videojuego con ese título" });
    next(error);
  }
});

app.get("/api/videojuegos", cache, async (req, res, next) => {
  try {
    const { plataforma, genero, precioMin, precioMax, enStock } = req.query;
    const filtro = {};

    if (plataforma) filtro.plataforma = plataforma;
    if (genero) filtro.genero = genero;
    if (precioMin || precioMax) {
      filtro.precio = {};
      if (precioMin) filtro.precio.$gte = Number(precioMin);
      if (precioMax) filtro.precio.$lte = Number(precioMax);
    }
    if (enStock === "true") filtro.stock = { $gt: 0 };

    const lista = await db.collection("videojuegos").find(filtro).toArray();
    res.json(lista);
  } catch (error) {
    next(error);
  }
});

app.get("/api/videojuegos/:id", contarConsulta, cache, async (req, res, next) => {
  try {
    if (!ObjectId.isValid(req.params.id))
      return res.status(400).json({ error: "El id no es válido" });

    const juego = await db
      .collection("videojuegos")
      .findOne({ _id: new ObjectId(req.params.id) });

    if (!juego) return res.status(404).json({ error: "Videojuego no encontrado" });
    res.json(juego);
  } catch (error) {
    next(error);
  }
});

app.put("/api/videojuegos/:id", async (req, res, next) => {
  try {
    if (!ObjectId.isValid(req.params.id))
      return res.status(400).json({ error: "El id no es válido" });

    const errores = validarVideojuego(req.body);
    if (errores.length > 0) return res.status(400).json({ errores });

    const datos = limpiarVideojuego(req.body);
    const resultado = await db
      .collection("videojuegos")
      .updateOne({ _id: new ObjectId(req.params.id) }, { $set: datos });

    if (resultado.matchedCount === 0)
      return res.status(404).json({ error: "Videojuego no encontrado" });

    await borrarCache();
    res.json({ _id: req.params.id, ...datos });
  } catch (error) {
    if (error.code === 11000)
      return res.status(409).json({ error: "Ya existe un videojuego con ese título" });
    next(error);
  }
});

app.delete("/api/videojuegos/:id", async (req, res, next) => {
  try {
    if (!ObjectId.isValid(req.params.id))
      return res.status(400).json({ error: "El id no es válido" });

    const resultado = await db
      .collection("videojuegos")
      .deleteOne({ _id: new ObjectId(req.params.id) });

    if (resultado.deletedCount === 0)
      return res.status(404).json({ error: "Videojuego no encontrado" });

    await borrarCache();
    res.json({ mensaje: "Videojuego eliminado" });
  } catch (error) {
    next(error);
  }
});

app.get("/api/reportes/ventas-por-estado", cache, async (req, res, next) => {
  try {
    const resultado = await db
      .collection("ventas")
      .aggregate([
        {
          $group: {
            _id: "$estado",
            cantidadVentas: { $sum: 1 },
            montoTotal: { $sum: "$total" },
          },
        },
        { $sort: { montoTotal: -1 } },
      ])
      .toArray();
    res.json(resultado);
  } catch (error) {
    next(error);
  }
});

app.get("/api/reportes/inventario-por-plataforma", cache, async (req, res, next) => {
  try {
    const resultado = await db
      .collection("videojuegos")
      .aggregate([
        {
          $group: {
            _id: "$plataforma",
            juegos: { $sum: 1 },
            unidadesEnStock: { $sum: "$stock" },
            precioPromedio: { $avg: "$precio" },
            valorInventario: { $sum: { $multiply: ["$precio", "$stock"] } },
          },
        },
        {
          $project: {
            plataforma: "$_id",
            _id: 0,
            juegos: 1,
            unidadesEnStock: 1,
            precioPromedio: { $round: ["$precioPromedio", 2] },
            valorInventario: { $round: ["$valorInventario", 2] },
          },
        },
        { $sort: { valorInventario: -1 } },
      ])
      .toArray();
    res.json(resultado);
  } catch (error) {
    next(error);
  }
});

app.get("/api/reportes/ventas-por-ciudad", cache, async (req, res, next) => {
  try {
    const resultado = await db
      .collection("ventas")
      .aggregate([
        { $match: { estado: "Completada" } },
        {
          $lookup: {
            from: "clientes",
            localField: "cliente",
            foreignField: "nombre",
            as: "datosCliente",
          },
        },
        { $unwind: "$datosCliente" },
        {
          $group: {
            _id: "$datosCliente.ciudad",
            ventas: { $sum: 1 },
            ingresos: { $sum: "$total" },
          },
        },
        { $sort: { ingresos: -1 } },
      ])
      .toArray();
    res.json(resultado);
  } catch (error) {
    next(error);
  }
});

app.get("/api/ranking", async (req, res, next) => {
  try {
    if (!redis.isReady) return res.status(503).json({ error: "Redis no está disponible" });

    const todos = await redis.zRangeWithScores("ranking:consultas", 0, -1);
    const top = todos.reverse().slice(0, 5);

    const ids = top.map((item) => new ObjectId(item.value));
    const juegos = await db.collection("videojuegos").find({ _id: { $in: ids } }).toArray();

    const resultado = top.map((item) => {
      const juego = juegos.find((j) => j._id.toString() === item.value);
      return { titulo: juego ? juego.titulo : "(eliminado)", consultas: item.score };
    });
    res.json(resultado);
  } catch (error) {
    next(error);
  }
});

app.post("/api/sesiones", async (req, res, next) => {
  try {
    if (!redis.isReady) return res.status(503).json({ error: "Redis no está disponible" });
    if (typeof req.body.usuario !== "string" || req.body.usuario.trim() === "")
      return res.status(400).json({ error: "usuario es obligatorio (texto)" });

    const token = randomUUID();
    const clave = `sesion:${token}`;
    await redis.hSet(clave, {
      usuario: req.body.usuario.trim(),
      creada: new Date().toISOString(),
    });
    await redis.expire(clave, TTL_SESION_SEGUNDOS);
    res.status(201).json({ token, expiraEnSegundos: TTL_SESION_SEGUNDOS });
  } catch (error) {
    next(error);
  }
});

app.get("/api/sesiones/:token", async (req, res, next) => {
  try {
    if (!redis.isReady) return res.status(503).json({ error: "Redis no está disponible" });

    const clave = `sesion:${req.params.token}`;
    const sesion = await redis.hGetAll(clave);
    if (Object.keys(sesion).length === 0)
      return res.status(401).json({ error: "Sesión inexistente o expirada" });

    const segundosRestantes = await redis.ttl(clave);
    res.json({ ...sesion, segundosRestantes });
  } catch (error) {
    next(error);
  }
});

app.use((req, res) => {
  res.status(404).json({ error: "Ruta no encontrada" });
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({ error: "Error interno del servidor" });
});

const videojuegosIniciales = [
  { titulo: "Minecraft", plataforma: "PC", genero: "Aventura", precio: 29.99, stock: 10 },
  { titulo: "Elden Ring", plataforma: "PC", genero: "RPG", precio: 59.99, stock: 5 },
  { titulo: "God of War", plataforma: "PlayStation 5", genero: "Accion", precio: 49.99, stock: 8 },
  { titulo: "FIFA 25", plataforma: "PlayStation 5", genero: "Deportes", precio: 69.99, stock: 12 },
  { titulo: "Halo Infinite", plataforma: "Xbox", genero: "Accion", precio: 39.99, stock: 6 },
  { titulo: "Mario Wonder", plataforma: "Nintendo Switch", genero: "Aventura", precio: 59.99, stock: 9 },
  { titulo: "Forza Horizon 5", plataforma: "Xbox", genero: "Carreras", precio: 39.99, stock: 7 },
  { titulo: "Hogwarts Legacy", plataforma: "PC", genero: "RPG", precio: 49.99, stock: 0 },
  { titulo: "Zelda", plataforma: "Nintendo Switch", genero: "Aventura", precio: 69.99, stock: 4 },
  { titulo: "Spider-Man 2", plataforma: "PlayStation 5", genero: "Accion", precio: 59.99, stock: 3 },
];

const clientesIniciales = [
  { nombre: "Carlos", ciudad: "Santo Domingo", telefono: "8091111111" },
  { nombre: "Laura", ciudad: "Santiago", telefono: "8092222222" },
  { nombre: "Miguel", ciudad: "La Romana", telefono: "8093333333" },
  { nombre: "Ana", ciudad: "Santo Domingo", telefono: "8094444444" },
  { nombre: "Jose", ciudad: "Punta Cana", telefono: "8095555555" },
  { nombre: "Sofia", ciudad: "Santiago", telefono: "8096666666" },
  { nombre: "Daniel", ciudad: "San Pedro", telefono: "8097777777" },
  { nombre: "Valeria", ciudad: "Santo Domingo", telefono: "8098888888" },
  { nombre: "Luis", ciudad: "La Romana", telefono: "8099999999" },
  { nombre: "Camila", ciudad: "Punta Cana", telefono: "8090000000" },
];

const ventasIniciales = [
  { cliente: "Carlos", videojuego: "Minecraft", total: 29.99, estado: "Completada" },
  { cliente: "Laura", videojuego: "Elden Ring", total: 59.99, estado: "Completada" },
  { cliente: "Miguel", videojuego: "FIFA 25", total: 69.99, estado: "Completada" },
  { cliente: "Ana", videojuego: "Mario Wonder", total: 59.99, estado: "Completada" },
  { cliente: "Jose", videojuego: "Hogwarts Legacy", total: 49.99, estado: "Pendiente" },
  { cliente: "Sofia", videojuego: "Forza Horizon 5", total: 39.99, estado: "Cancelada" },
  { cliente: "Daniel", videojuego: "Halo Infinite", total: 39.99, estado: "Completada" },
  { cliente: "Valeria", videojuego: "Zelda", total: 69.99, estado: "Completada" },
  { cliente: "Luis", videojuego: "God of War", total: 49.99, estado: "Pendiente" },
  { cliente: "Camila", videojuego: "Spider-Man 2", total: 59.99, estado: "Completada" },
];

async function cargarDatosIniciales() {
  const colecciones = [
    ["videojuegos", videojuegosIniciales],
    ["clientes", clientesIniciales],
    ["ventas", ventasIniciales],
  ];

  for (const [nombre, datos] of colecciones) {
    const coleccion = db.collection(nombre);
    if ((await coleccion.countDocuments()) === 0) {
      await coleccion.insertMany(datos);
      console.log(`Datos iniciales cargados en "${nombre}" (${datos.length})`);
    }
  }
}

async function iniciar() {
  try {
    await client.connect();
    db = client.db(DB_NAME);

    await cargarDatosIniciales();

    try {
      await redis.connect();
      console.log("Conectado a Redis (caché activa)");
    } catch {
      console.log("Redis no está disponible: la API funcionará sin caché");
    }

    await db.collection("videojuegos").createIndex({ titulo: 1 }, { unique: true });

    await db.collection("ventas").createIndex({ estado: 1 });

    console.log(`Conectado a MongoDB (base: ${DB_NAME})`);
    app.listen(PORT, () => console.log(`API lista en http://localhost:${PORT}`));
  } catch (error) {
    console.error("No se pudo iniciar la API:", error.message);
    process.exit(1);
  }
}

iniciar();
