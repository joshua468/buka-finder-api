package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"

	"github.com/buka/fooddelivery/internal/seedgen"
)

func main() {
	out := flag.String("out", "frontend/api/_lib/seed.json", "path to write the deterministic demo dataset")
	flag.Parse()

	data := seedgen.Generate()
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(data); err != nil {
		log.Fatalf("encode: %v", err)
	}
	if err := os.WriteFile(*out, buf.Bytes(), 0644); err != nil {
		log.Fatalf("write %s: %v", *out, err)
	}
	fmt.Printf("exported %d restaurants, %d menu items, %d customers, %d orders to %s (%d bytes)\n",
		len(data.Restaurants), len(data.MenuItems), len(data.Customers), len(data.Orders), *out, buf.Len())
}
