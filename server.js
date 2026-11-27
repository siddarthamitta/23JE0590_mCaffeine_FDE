import express from 'express';

const app = express();
const port = Number(process.env.PORT || 3000);

app.get('/', (_req, res) => {
  res.type('text/plain').send('mCaffeine PO API is running\n');
});

const server = app.listen(port, '0.0.0.0');

server.on('listening', () => {
  console.log(`Listening on port ${server.address().port}`);
});
