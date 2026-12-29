#include <stdio.h>

typedef struct { float x, y, z; int health; char name[16]; } Enemy;
static Enemy enemies[32];
int count;
float gravity = 9.81f;

__attribute__((noinline)) int spawn(const char *name, float x) {
  if (count >= 32) { printf("too many enemies\n"); return -1; }
  Enemy *e = &enemies[count];
  e->x = x; e->y = 10.0f;
#ifdef CHANGED
  e->health = 120;
#else
  e->health = 100;
#endif
  snprintf(e->name, sizeof e->name, "%s", name);
  return count++;
}

__attribute__((noinline)) unsigned hash(const unsigned char *s, int n) {
  unsigned h = 5381;
#ifdef CHANGED
  for (unsigned i = 0; i < (unsigned)n; i++) h = h * 33 + s[i];
#else
  for (int i = 0; i < n; i++) h = h * 33 ^ s[i];
#endif
  return h;
}

__attribute__((noinline)) void tick(float dt) {
  for (int i = 0; i < count; i++) {
    enemies[i].y -= gravity * dt * 0.5f;
    if (enemies[i].y < -10.0f) { enemies[i].health = 0; printf("%s fell\n", enemies[i].name); }
  }
}

int main(int argc, char **argv) {
  spawn(argc > 1 ? argv[1] : "goblin", 3.5f);
  tick(0.016f);
  return (int)(hash((const unsigned char *)argv[0], 4) & 1);
}
